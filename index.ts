/**
 * bash-stuck-guard — Pi extension: interrupt likely-stuck bash commands.
 *
 * Problem (pi core issue evidence): Pi's built-in bash tool has NO default
 * timeout. An unbounded command (whole-disk `find /`, deadlocked `psql`,
 * infinite loop) blocks the turn forever; the only escape is manual Esc.
 * Maintainers declined a core default (see earendil-works/pi#1335) and
 * suggested extensions / AGENTS.md guidance instead.
 *
 * What this extension does — only for bash calls WITHOUT an explicit
 * `timeout` parameter (an explicit timeout opts out completely):
 *
 *   1. After `triggerMs` (default 90s) of wall-clock runtime, ask a
 *      classifier model (default: opencode-go/jev-1.14, a TypeSafe System
 *      One decision model) via `ctx.modelRegistry.classify()` whether the
 *      command looks stuck and should be interrupted.
 *   2. The classifier picks one rung: kill now / wait +120s / wait +210s /
 *      wait +510s / never. If the command finishes on its own before its
 *      deadline, nothing happens (success untouched).
 *   3. If a classification attempt fails or times out (`classifyTimeoutMs`,
 *      default 5s), immediately switch to the backup classifier
 *      (`backupClassifier` in config). If the backup also fails, wait
 *      `retryDelayMs` (default 30s), then repeat primary -> backup, up to
 *      `maxRounds` (default 2) rounds. If the command ended meanwhile, the
 *      retry (and any late verdict) is discarded via a per-run settled flag.
 *   4. If all attempts fail, fall back to a default deadline of
 *      trigger + `defaultWaitMs` (default 300s), after which the command is
 *      killed with a "default time limit" message (which does not blame the
 *      classifier).
 *   5. Kills are reported to the model with guidance to reflect on the
 *      command's scope and, if the command is legitimate, re-run it with an
 *      explicit `timeout` parameter (which opts out of this guard).
 *
 * Mechanism: re-register the built-in `bash` tool (official override path),
 * delegate to `createBashToolDefinition(ctx.cwd)`, and merge the caller's
 * abort signal (Esc) with a guard-owned AbortController. The explicit
 * model-supplied `timeout` is stripped on the monitored path so the
 * built-in fixed timer cannot pre-empt the classifier's discretion.
 * Codemode `tools.bash()` calls route through the same tool registry, so
 * they are guarded too. `bg_run` and other tools are NOT affected.
 *
 * Configuration: JSON file at ~/.pi/agent/bash-stuck-guard.json (next to
 * Pi's other agent config files), re-read at each bash call's trigger
 * snapshot. On first load, if that file does not exist, the extension
 * initializes it with the default config (no manual copy step). Lookup
 * order:
 *   $PI_BASH_GUARD_CONFIG
 *   ~/.pi/agent/bash-stuck-guard.json   (primary; auto-created if missing)
 *   <extension-dir>/bash-stuck-guard.json (fallback only)
 *   ~/.pi/bash-stuck-guard.json
 * Precedence: environment variables > JSON file > built-in defaults.
 * Env overrides: PI_BASH_GUARD=0|1, PI_BASH_GUARD_TRIGGER_MS,
 * PI_BASH_GUARD_CLASSIFY_TIMEOUT_MS, PI_BASH_GUARD_RETRY_DELAY_MS,
 * PI_BASH_GUARD_MAX_ROUNDS (legacy alias PI_BASH_GUARD_MAX_ATTEMPTS),
 * PI_BASH_GUARD_DEFAULT_WAIT_MS,
 * PI_BASH_GUARD_WAITS_MS ("120000,210000,510000"),
 * PI_BASH_GUARD_CLASSIFIER_PROVIDER, PI_BASH_GUARD_CLASSIFIER_MODEL,
 * PI_BASH_GUARD_BACKUP_CLASSIFIER_PROVIDER, PI_BASH_GUARD_BACKUP_CLASSIFIER_MODEL,
 * PI_BASH_GUARD_DEBUG=1 (log decisions to stderr).
 *
 * The classifier prompt (instructions + criteria templates) lives ONLY in
 * `prompt.json` next to this file — there is intentionally no built-in copy
 * in code, so editing that file always changes the real request.
 * `{waitSeconds}` in wait_* criteria is substituted from the active config
 * at call time. If prompt.json is missing or invalid, classification is
 * treated as unavailable (both primary and backup fail, then the default
 * deadline applies) rather than silently using a stale embedded prompt.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const EXT_DIR = ((): string => {
	const fallback = join(homedir(), ".pi", "agent", "extensions", "bash-stuck-guard");
	try {
		const dir = dirname(fileURLToPath(import.meta.url));
		return existsSync(dir) ? dir : fallback;
	} catch {
		return fallback;
	}
})();

const DEBUG = process.env.PI_BASH_GUARD_DEBUG === "1";

function debug(message: string): void {
	if (DEBUG) console.error(`[bash-stuck-guard] ${message}`);
}

// ---------------------------------------------------------------------------
// Prompt (separate file: prompt.json next to this extension)
// ---------------------------------------------------------------------------

interface PromptDef {
	instructions: string;
	criteria: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Trimmed fallback structure only: the actual prompt text lives solely in
// prompt.json. loadPrompt() returns null when the file is missing/invalid,
// and classification then counts as failed (backup / default deadline).
function loadPrompt(): PromptDef | null {
	let raw: string;
	try {
		raw = readFileSync(join(EXT_DIR, "prompt.json"), "utf8").replace(/^\uFEFF/, "");
	} catch (error) {
		debug(`prompt.json unreadable (${error instanceof Error ? error.message : String(error)}) — classification unavailable`);
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		debug(`prompt.json parse failed (${error instanceof Error ? error.message : String(error)}) — classification unavailable`);
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.instructions !== "string" || !parsed.instructions) {
		debug("prompt.json missing/invalid instructions — classification unavailable");
		return null;
	}
	if (!isRecord(parsed.criteria)) {
		debug("prompt.json missing/invalid criteria — classification unavailable");
		return null;
	}
	const criteria: Record<string, string> = {};
	for (const key of ["kill_now", "wait_120", "wait_210", "wait_510", "never"]) {
		const value = parsed.criteria[key];
		if (typeof value !== "string" || !value) {
			debug(`prompt.json criteria.${key} missing/invalid — classification unavailable`);
			return null;
		}
		criteria[key] = value;
	}
	return { instructions: parsed.instructions, criteria };
}

function buildCriteria(cfg: GuardConfig, prompt: PromptDef): Record<string, string> {
	const criteria: Record<string, string> = {};
	for (const key of Object.keys(cfg.waitsMs)) {
		const template = prompt.criteria[key] ?? key;
		criteria[key] = key.startsWith("wait_")
			? template.replaceAll("{waitSeconds}", String(Math.round((cfg.waitsMs[key] ?? 0) / 1000)))
			: template;
	}
	return criteria;
}

// ---------------------------------------------------------------------------
// Config (JSON file + env overrides)
// ---------------------------------------------------------------------------

interface ModelRef {
	provider: string;
	model: string;
}

interface GuardConfig {
	enabled: boolean;
	triggerMs: number;
	classifyTimeoutMs: number;
	retryDelayMs: number;
	maxRounds: number;
	confidenceMin: number;
	defaultWaitMs: number;
	waitsMs: Record<string, number>;
	classifier: ModelRef;
	backupClassifier: ModelRef | null;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const DEFAULT_CONFIG: GuardConfig = {
	enabled: true,
	triggerMs: 90_000,
	classifyTimeoutMs: 5_000,
	retryDelayMs: 30_000,
	maxRounds: 2,
	confidenceMin: 0.5,
	defaultWaitMs: 300_000,
	waitsMs: { kill_now: 0, wait_120: 120_000, wait_210: 210_000, wait_510: 510_000, never: -1 },
	classifier: { provider: "opencode-go", model: "jev-1.14" },
	backupClassifier: { provider: "opencode-go", model: "gemini-decision-1" },
};

function configPaths(): string[] {
	const paths: string[] = [];
	const override = process.env.PI_BASH_GUARD_CONFIG;
	if (override) paths.push(override);
	paths.push(join(homedir(), ".pi", "agent", "bash-stuck-guard.json"));
	paths.push(join(EXT_DIR, "bash-stuck-guard.json"));
	paths.push(join(homedir(), ".pi", "bash-stuck-guard.json"));
	return [...new Set(paths)];
}

function num(value: unknown, fallback: number, opts?: { min?: number; max?: number }): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	let result = value;
	if (opts?.min !== undefined) result = Math.max(opts.min, result);
	if (opts?.max !== undefined) result = Math.min(opts.max, result);
	return result;
}

function envInt(name: string): number | undefined {
	const raw = process.env[name];
	if (!raw) return undefined;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

let primaryConfigInitAttempted = false;

function ensurePrimaryConfigExists(): void {
	if (primaryConfigInitAttempted || process.env.PI_BASH_GUARD_CONFIG) return;
	primaryConfigInitAttempted = true;
	const primary = join(homedir(), ".pi", "agent", "bash-stuck-guard.json");
	if (existsSync(primary)) return;
	try {
		writeFileSync(primary, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx" });
		debug(`initialized default config at ${primary}`);
	} catch {
		// Read-only home or a concurrent writer won the race: fall through
		// to the other candidates / built-in defaults silently.
	}
}

function loadConfig(): GuardConfig {
	ensurePrimaryConfigExists();
	const cfg: GuardConfig = {
		...DEFAULT_CONFIG,
		waitsMs: { ...DEFAULT_CONFIG.waitsMs },
		classifier: { ...DEFAULT_CONFIG.classifier },
		backupClassifier: DEFAULT_CONFIG.backupClassifier ? { ...DEFAULT_CONFIG.backupClassifier } : null,
	};

	for (const path of configPaths()) {
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			// Missing file: try the next candidate. Other read errors: same.
			if ((error as { code?: string })?.code !== "ENOENT") {
				debug(`config ${path} unreadable: ${error instanceof Error ? error.message : String(error)}`);
			}
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
		} catch (error) {
			// Present but broken: stop here (do not silently fall through to a
			// stale candidate or surprise-enable with defaults).
			debug(`config ${path} parse failed, using built-in defaults: ${error instanceof Error ? error.message : String(error)}`);
			break;
		}
		if (!isRecord(parsed)) {
			debug(`config ${path} is not a JSON object, using built-in defaults`);
			break;
		}
		if (typeof parsed.enabled === "boolean") cfg.enabled = parsed.enabled;
		cfg.triggerMs = num(parsed.triggerMs, cfg.triggerMs, { min: 0, max: MAX_TIMEOUT_MS });
		cfg.classifyTimeoutMs = num(parsed.classifyTimeoutMs, cfg.classifyTimeoutMs, { min: 0, max: MAX_TIMEOUT_MS });
		cfg.retryDelayMs = num(parsed.retryDelayMs, cfg.retryDelayMs, { min: 0, max: MAX_TIMEOUT_MS });
		cfg.maxRounds = Math.max(1, Math.round(num(parsed.maxRounds, num(parsed.maxAttempts, cfg.maxRounds), { min: 1 })));
		cfg.confidenceMin = num(parsed.confidenceMin, cfg.confidenceMin, { min: 0, max: 1 });
		cfg.defaultWaitMs = num(parsed.defaultWaitMs, cfg.defaultWaitMs, { min: 0, max: MAX_TIMEOUT_MS });
		if (isRecord(parsed.waitsMs)) {
			for (const key of ["wait_120", "wait_210", "wait_510"]) {
				cfg.waitsMs[key] = num(parsed.waitsMs[key], cfg.waitsMs[key], { min: 0, max: MAX_TIMEOUT_MS });
			}
		}
		if (isRecord(parsed.classifier)) {
			if (typeof parsed.classifier.provider === "string" && parsed.classifier.provider) {
				cfg.classifier.provider = parsed.classifier.provider;
			}
			if (typeof parsed.classifier.model === "string" && parsed.classifier.model) {
				cfg.classifier.model = parsed.classifier.model;
			}
		}
		if (parsed.backupClassifier === null) {
			cfg.backupClassifier = null;
		} else if (isRecord(parsed.backupClassifier)) {
			const backup: ModelRef = cfg.backupClassifier ? { ...cfg.backupClassifier } : { provider: "", model: "" };
			if (typeof parsed.backupClassifier.provider === "string" && parsed.backupClassifier.provider) backup.provider = parsed.backupClassifier.provider;
			if (typeof parsed.backupClassifier.model === "string" && parsed.backupClassifier.model) backup.model = parsed.backupClassifier.model;
			cfg.backupClassifier = backup.provider && backup.model ? backup : null;
		} else if (parsed.backupClassifier !== undefined) {
			debug(`config ${path}: backupClassifier has unexpected type, keeping default backup`);
		}
		break; // first readable config wins
	}

	// Environment overrides JSON.
	if (process.env.PI_BASH_GUARD === "0") cfg.enabled = false;
	if (process.env.PI_BASH_GUARD === "1") cfg.enabled = true;
	const trigger = envInt("PI_BASH_GUARD_TRIGGER_MS");
	if (trigger !== undefined) cfg.triggerMs = Math.min(trigger, MAX_TIMEOUT_MS);
	const classifyTimeout = envInt("PI_BASH_GUARD_CLASSIFY_TIMEOUT_MS");
	if (classifyTimeout !== undefined) cfg.classifyTimeoutMs = Math.min(classifyTimeout, MAX_TIMEOUT_MS);
	const retryDelay = envInt("PI_BASH_GUARD_RETRY_DELAY_MS");
	if (retryDelay !== undefined) cfg.retryDelayMs = Math.min(retryDelay, MAX_TIMEOUT_MS);
	const maxRounds = envInt("PI_BASH_GUARD_MAX_ROUNDS") ?? envInt("PI_BASH_GUARD_MAX_ATTEMPTS");
	if (maxRounds !== undefined) cfg.maxRounds = Math.max(1, maxRounds);
	const defaultWait = envInt("PI_BASH_GUARD_DEFAULT_WAIT_MS");
	if (defaultWait !== undefined) cfg.defaultWaitMs = Math.min(defaultWait, MAX_TIMEOUT_MS);
	const waitsRaw = process.env.PI_BASH_GUARD_WAITS_MS;
	if (waitsRaw) {
		const parts = waitsRaw.split(",").map((part) => Number.parseInt(part.trim(), 10));
		["wait_120", "wait_210", "wait_510"].forEach((key, index) => {
			if (Number.isFinite(parts[index]) && parts[index] >= 0) cfg.waitsMs[key] = Math.min(parts[index], MAX_TIMEOUT_MS);
		});
	}
	if (process.env.PI_BASH_GUARD_CLASSIFIER_PROVIDER) cfg.classifier.provider = process.env.PI_BASH_GUARD_CLASSIFIER_PROVIDER;
	if (process.env.PI_BASH_GUARD_CLASSIFIER_MODEL) cfg.classifier.model = process.env.PI_BASH_GUARD_CLASSIFIER_MODEL;
	const backupProvider = process.env.PI_BASH_GUARD_BACKUP_CLASSIFIER_PROVIDER;
	const backupModel = process.env.PI_BASH_GUARD_BACKUP_CLASSIFIER_MODEL;
	if (backupProvider || backupModel) {
		const base: ModelRef = cfg.backupClassifier ?? { provider: "", model: "" };
		cfg.backupClassifier = {
			provider: backupProvider || base.provider,
			model: backupModel || base.model,
		};
		if (!cfg.backupClassifier.provider || !cfg.backupClassifier.model) {
			debug("backup classifier env override incomplete — backup disabled");
			cfg.backupClassifier = null;
		}
	}
	// A zero classify timeout would make classification almost surely fail;
	// fall back to the default instead of honoring an absurd value.
	if (cfg.classifyTimeoutMs < 1) cfg.classifyTimeoutMs = DEFAULT_CONFIG.classifyTimeoutMs;
	// Cap rounds so a misconfigured huge value cannot postpone the default
	// deadline indefinitely while classifiers keep failing.
	cfg.maxRounds = Math.min(10, cfg.maxRounds);

	return cfg;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const head = Math.ceil(maxChars * 0.6);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n...[truncated]...\n${text.slice(-tail)}`;
}

function lastLines(text: string, maxLines: number, maxChars: number): string {
	const lines = stripAnsi(text).split("\n").slice(-maxLines);
	const joined = lines.join("\n");
	return joined.length <= maxChars ? joined : joined.slice(-maxChars);
}

type KillReason = "classifier" | "default-timeout";
type AbortSource = "user" | KillReason;

interface RunState {
	id: string;
	command: string;
	startedAt: number;
	triggerMs: number;
	controller: AbortController;
	settled: boolean;
	abortSource: AbortSource | null;
	killReason: KillReason | null;
	triggerTimer: ReturnType<typeof setTimeout> | null;
	killTimer: ReturnType<typeof setTimeout> | null;
	sleepTimer: ReturnType<typeof setTimeout> | null;
	sleepResolve: (() => void) | null;
	classifyController: AbortController | null;
	classifyCancel: (() => void) | null;
	observedOutput: boolean;
	lastOutputAt: number;
	lastFingerprint: string;
	lastSnapshot: string;
	lastDetails: any;
}

const activeRuns = new Map<string, RunState>();

function cleanupRun(run: RunState): void {
	run.settled = true;
	if (run.triggerTimer) {
		clearTimeout(run.triggerTimer);
		run.triggerTimer = null;
	}
	if (run.killTimer) {
		clearTimeout(run.killTimer);
		run.killTimer = null;
	}
	if (run.sleepTimer) {
		clearTimeout(run.sleepTimer);
		run.sleepTimer = null;
	}
	run.sleepResolve?.();
	run.sleepResolve = null;
	run.classifyCancel?.();
	run.classifyCancel = null;
	run.classifyController?.abort();
	run.classifyController = null;
	if (activeRuns.get(run.id) === run) activeRuns.delete(run.id);
}

function interruptibleSleep(run: RunState, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			run.sleepTimer = null;
			run.sleepResolve = null;
			resolve();
		}, ms);
		run.sleepTimer = timer;
		run.sleepResolve = () => {
			clearTimeout(timer);
			run.sleepTimer = null;
			run.sleepResolve = null;
			resolve();
		};
	});
}

function killMessage(reason: KillReason, elapsedSec: number): string {
	if (reason === "classifier") {
		return (
			`命令被分类器模型判定异常，并在执行约 ${elapsedSec} 秒后打断。` +
			`请反思该命令涉及的范围是否有误（如搜索范围过大、参数过宽、陷入死循环、或在等待一个不会发生的事情）。` +
			`若你判断该命令本身没有问题，请重新执行该命令，并传入 timeout 参数设定执行时限（设置时限后将不再触发分类器模型的检查）。`
		);
	}
	return (
		`命令超过默认时限被打断：已执行约 ${elapsedSec} 秒仍未结束。` +
		`若该耗时属合理，请重新执行该命令，并传入 timeout 参数设定执行时限（设置时限后将不再触发默认时限检查）。`
	);
}

function scheduleKill(run: RunState, delayMs: number, reason: KillReason): void {
	if (run.settled) return;
	const fire = (): void => {
		// Final settled check: a verdict that arrives after the command ended
		// on its own is discarded — nothing is aborted, nothing is reported.
		// First-wins latch: whoever aborts first (user Esc vs guard) owns the
		// attribution shown in the result.
		if (run.settled || run.abortSource) return;
		run.abortSource = reason;
		run.killReason = reason;
		debug(`run ${run.id}: aborting (${reason}) after ${Math.round((Date.now() - run.startedAt) / 1000)}s`);
		run.controller.abort();
	};
	if (delayMs <= 0) {
		fire();
		return;
	}
	run.killTimer = setTimeout(fire, delayMs);
}

async function classifyOnce(run: RunState, ctx: ExtensionContext, cfg: GuardConfig, target: ModelRef): Promise<string | null> {
	let model: ReturnType<ExtensionContext["modelRegistry"]["findOfType"]>;
	try {
		model = ctx.modelRegistry.findOfType("classifier", target.provider, target.model);
	} catch (error) {
		debug(`run ${run.id}: classifier lookup threw ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
	if (!model) {
		debug(`run ${run.id}: classifier model ${target.provider}/${target.model} not found`);
		return null;
	}
	try {
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
			debug(`run ${run.id}: classifier model has no configured auth`);
			return null;
		}
	} catch {
		// hasConfiguredAuth is best-effort; classify() itself reports auth errors.
	}

	const now = Date.now();
	const state: Record<string, unknown> = {
		command: truncateMiddle(run.command, 500),
		elapsedSec: Math.round((now - run.startedAt) / 1000),
		// When output cannot be observed (no onUpdate channel), say so
		// explicitly instead of reporting a fictitious silence.
		silenceSec: run.observedOutput ? Math.round((now - run.lastOutputAt) / 1000) : null,
		outputSnapshotCharsApprox: run.observedOutput ? run.lastSnapshot.length : null,
		outputObserved: run.observedOutput,
		outputTail: run.observedOutput ? lastLines(run.lastSnapshot, 30, 3_000) : null,
	};

	const prompt = loadPrompt();
	if (!prompt) return null;
	debug(`run ${run.id}: using prompt.json instructions (${prompt.instructions.length} chars) for ${target.provider}/${target.model}`);
	const ctl = new AbortController();
	run.classifyController = ctl;
	// Cleanup (command ended / session shutdown) resolves this promise so
	// the race below settles immediately instead of waiting out a provider
	// that ignores the abort signal or a long classify timeout timer.
	let cancelResolve: ((value: null) => void) | null = null;
	const cancelPromise = new Promise<null>((resolve) => {
		cancelResolve = resolve;
		run.classifyCancel = () => resolve(null);
	});
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<null>((resolve) => {
		timeoutHandle = setTimeout(() => {
			ctl.abort();
			resolve(null);
		}, cfg.classifyTimeoutMs);
	});
	const classifyPromise = ctx.modelRegistry
		.classify(
			model,
			{
				state: state as never,
				questions: {
					verdict: {
						type: "choice",
						instructions: prompt.instructions,
						criteria: buildCriteria(cfg, prompt),
					},
				},
			},
			{ signal: ctl.signal },
		)
		.catch(() => null);
	// If the race loses, the abandoned classify promise must not go unhandled.
	classifyPromise.catch(() => {});

	try {
		// Race the classify call against our own deadline and against
		// cleanup cancellation: an AbortSignal alone is cooperative — a
		// provider that ignores it would hang the guard forever. The races
		// guarantee the timeout/cancellation regardless.
		const result = await Promise.race([classifyPromise, timeoutPromise, cancelPromise]);
		if (!result) {
			debug(`run ${run.id}: classify timed out after ${cfg.classifyTimeoutMs}ms (${target.provider}/${target.model})`);
			return null;
		}
		if (result.stopReason !== "stop") {
			debug(`run ${run.id}: classify failed stopReason=${result.stopReason} ${result.errorMessage ?? ""}`.trim());
			return null;
		}
		const answer = result.answers.verdict;
		if (!answer || answer.type !== "choice" || !Object.hasOwn(cfg.waitsMs, answer.choice)) {
			debug(`run ${run.id}: classify returned unusable answer`);
			return null;
		}
		const probability = answer.probabilities[answer.choice] ?? 0;
		if (!Number.isFinite(probability) || probability < cfg.confidenceMin) {
			debug(`run ${run.id}: classify low confidence ${answer.choice}@${probability}`);
			return null;
		}
		debug(`run ${run.id}: classifier chose ${answer.choice} (p=${probability.toFixed(2)})`);
		return answer.choice;
	} catch (error) {
		debug(`run ${run.id}: classify threw ${error instanceof Error ? error.message : String(error)}`);
		return null;
	} finally {
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (run.classifyController === ctl) run.classifyController = null;
		if (cancelResolve && run.classifyCancel) run.classifyCancel = null;
	}
}

async function onTrigger(run: RunState, ctx: ExtensionContext): Promise<void> {
	debug(`run ${run.id}: trigger reached after ${Math.round((Date.now() - run.startedAt) / 1000)}s`);
	// Snapshot config once for the whole decision sequence: mid-run edits
	// apply from the next bash call, not halfway through this one.
	const cfg = loadConfig();
	let choice: string | null = null;
	for (let round = 1; round <= cfg.maxRounds && !choice; round++) {
		// Primary first, then the backup classifier (if configured and distinct).
		const targets: ModelRef[] = [cfg.classifier];
		if (
			cfg.backupClassifier &&
			(cfg.backupClassifier.provider !== cfg.classifier.provider || cfg.backupClassifier.model !== cfg.classifier.model)
		) {
			targets.push(cfg.backupClassifier);
		}
		for (const target of targets) {
			if (run.settled) return; // command ended while we were deciding — discard everything
			try {
				choice = await classifyOnce(run, ctx, cfg, target);
			} catch (error) {
				debug(`run ${run.id}: classify attempt threw (${target.provider}/${target.model}): ${error instanceof Error ? error.message : String(error)}`);
				choice = null;
			}
			if (run.settled) return; // ended during the classify round-trip — verdict is void
			if (choice) break;
			// Any failure (timeout / error / low confidence) falls through to
			// the next target immediately — no wait between primary and backup.
		}
		if (!choice && round < cfg.maxRounds) {
			await interruptibleSleep(run, cfg.retryDelayMs);
			// loop head re-checks settled before spending another classify call
		}
	}
	if (run.settled) return;
	if (!choice) {
		// All attempts failed: default deadline anchored at the trigger point.
		const deadline = run.startedAt + run.triggerMs + cfg.defaultWaitMs;
		scheduleKill(run, deadline - Date.now(), "default-timeout");
		return;
	}
	if (choice === "never") {
		debug(`run ${run.id}: classifier chose never — no kill scheduled`);
		return;
	}
	scheduleKill(run, cfg.waitsMs[choice] ?? 0, "classifier");
}

async function buildKillResult(run: RunState, partialDisplay: string, elapsedSec: number, reason: KillReason): Promise<any> {
	// Display text keeps the built-in "[Showing last … Full output: path]"
	// suffix (useful for the model). The structured output mirrors the
	// built-in `readFullOutput(1MiB)` semantics exactly:
	// - file <= 1MiB: output is the complete content, truncated=false,
	//   and NO full_output_path/error fields are emitted;
	// - file > 1MiB: head+tail halves around an omission marker,
	//   truncated=true, and full_output_path is emitted;
	// - no file: the stripped display text (retained tail), truncated
	//   only if the temp-file save failed and bytes are actually missing.
	let structuredOutput = partialDisplay.replace(/\n\n\[Showing [^\]]*\]$/, "");
	let truncated = false;
	let fullOutputPath: string | undefined;
	let fullOutputError: string | undefined;
	const details = run.lastDetails;
	const detailsPath = typeof details?.fullOutputPath === "string" && details.fullOutputPath ? details.fullOutputPath : undefined;
	const detailsError = details?.fullOutputError ? String(details.fullOutputError) : undefined;
	if (detailsPath) {
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			handle = await open(detailsPath, "r");
			const size = (await handle.stat()).size;
			const limit = 1024 * 1024;
			if (size <= limit) {
				structuredOutput = new TextDecoder().decode(await handle.readFile());
				truncated = false;
			} else {
				const headBytes = Math.floor(limit / 2);
				const tailBytes = limit - headBytes;
				const head = Buffer.alloc(headBytes);
				const tail = Buffer.alloc(tailBytes);
				const headRead = await handle.read(head, 0, headBytes, 0);
				const tailRead = await handle.read(tail, 0, tailBytes, size - tailBytes);
				const headText = new TextDecoder().decode(head.subarray(0, headRead.bytesRead), { stream: true });
				let tailStart = 0;
				const tailBuf = tail.subarray(0, tailRead.bytesRead);
				while (tailStart < tailBuf.length && (tailBuf[tailStart] & 0xc0) === 0x80) tailStart++;
				const tailText = new TextDecoder().decode(tailBuf.subarray(tailStart));
				const omitted = size - headBytes - tailBytes;
				structuredOutput = `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`;
				truncated = true;
				fullOutputPath = detailsPath;
			}
		} catch {
			// Read failed: keep the stripped display text, emit no path/error.
			truncated = false;
			fullOutputPath = undefined;
		} finally {
			await handle?.close().catch(() => {});
		}
	} else if (detailsError) {
		const totalBytes = typeof details?.truncation?.totalBytes === "number" ? details.truncation.totalBytes : 0;
		if (totalBytes > Buffer.byteLength(structuredOutput)) {
			truncated = true;
			fullOutputError = detailsError;
		}
	}
	return {
		content: [{ type: "text", text: `${partialDisplay ? `${partialDisplay}\n\n` : ""}${killMessage(reason, elapsedSec)}` }],
		...(details ? { details } : {}),
		isError: true,
		structuredContent: {
			output: structuredOutput,
			truncated,
			...(truncated && fullOutputPath ? { full_output_path: fullOutputPath } : {}),
			...(truncated && fullOutputError ? { full_output_error: fullOutputError } : {}),
			exit_code: 124,
			wall_time_seconds: elapsedSec,
		},
	};
}

export default function (pi: ExtensionAPI) {
	const template = createBashToolDefinition(process.cwd());
	const initialCfg = loadConfig();

	pi.registerTool({
		...template,
		name: "bash",
		label: "bash",
		description:
			`${template.description} Commands without an explicit timeout are monitored by the bash` +
			` stuck-guard: after ${Math.round(initialCfg.triggerMs / 1000)}s a classifier model judges whether the command` +
			` appears stuck and may interrupt it. Pass timeout to opt out of the check.`,
		parameters: template.parameters,
		execute: async (toolCallId: string, params: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext) => {
			const builtin = createBashToolDefinition(ctx.cwd);
			const cfg = loadConfig();

			// Explicit timeout = the model took responsibility. Fully opt out:
			// delegate untouched (built-in fixed timer applies as designed).
			// The same applies when the guard is disabled in config.
			if (!cfg.enabled || params.timeout !== undefined) {
				return builtin.execute(toolCallId, params, signal, onUpdate, ctx);
			}

			const mine = new AbortController();
			const run: RunState = {
				id: toolCallId,
				command: params.command,
				startedAt: Date.now(),
				triggerMs: cfg.triggerMs,
				controller: mine,
				settled: false,
				abortSource: null,
				killReason: null,
				triggerTimer: null,
				killTimer: null,
				sleepTimer: null,
				sleepResolve: null,
				classifyController: null,
				classifyCancel: null,
				observedOutput: onUpdate !== undefined && onUpdate !== null,
				lastOutputAt: Date.now(),
				lastFingerprint: "",
				lastSnapshot: "",
				lastDetails: null,
			};
			// Forward the caller's abort (user pressed Esc) into our controller.
			// First-wins attribution: if the guard already fired, the result
			// keeps the guard's explanation; otherwise Esc owns the abort.
			const onOuterAbort = (): void => {
				if (!run.abortSource) run.abortSource = "user";
				mine.abort();
			};
			if (signal) {
				if (signal.aborted) onOuterAbort();
				else signal.addEventListener("abort", onOuterAbort, { once: true });
			}
			activeRuns.set(toolCallId, run);
			run.triggerTimer = setTimeout(() => {
				void onTrigger(run, ctx).catch((error) => {
					debug(`onTrigger failed: ${error instanceof Error ? error.message : String(error)}`);
				});
			}, cfg.triggerMs);

			const wrappedOnUpdate = onUpdate
				? (update: any): void => {
						if (update?.details) run.lastDetails = update.details;
						const text: unknown = update?.content?.[0]?.text;
						if (typeof text === "string" && text.length > 0) {
							// Any arrived update counts as activity — even a repeated
							// heartbeat line whose snapshot fingerprint is unchanged
							// once the display tail hits its cap.
							run.lastOutputAt = Date.now();
							const fingerprint = `${text.length}|${text.slice(-200)}`;
							if (fingerprint !== run.lastFingerprint) {
								run.lastFingerprint = fingerprint;
								run.lastSnapshot = text;
							}
						}
						onUpdate(update);
					}
				: undefined;

			try {
				// Strip timeout: the built-in ops timer would fire at a fixed
				// deadline and pre-empt the classifier's discretion.
				return await builtin.execute(
					toolCallId,
					{ command: params.command, timeout: undefined },
					mine.signal,
					wrappedOnUpdate,
					ctx,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (run.killReason && run.abortSource === run.killReason && message.includes("Command aborted")) {
					const partial = message.replace(/\n\nCommand aborted$/, "").replace(/^Command aborted$/, "");
					const elapsedSec = Math.round((Date.now() - run.startedAt) / 1000);
					debug(`run ${run.id}: killed by guard (${run.killReason}) at ${elapsedSec}s`);
					return buildKillResult(run, partial, elapsedSec, run.killReason);
				}
				throw error;
			} finally {
				cleanupRun(run);
				if (signal) signal.removeEventListener("abort", onOuterAbort);
			}
		},
	});

	pi.on("session_shutdown", () => {
		for (const run of [...activeRuns.values()]) {
			cleanupRun(run);
			if (!run.controller.signal.aborted) run.controller.abort();
		}
	});
}
