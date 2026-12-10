import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXT_ROOT, MAX_TIMEOUT_MS, debug, isRecord } from "./util.ts";

export interface ModelRef {
	provider: string;
	model: string;
}

export interface GuardConfig {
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

export const DEFAULT_CONFIG: GuardConfig = {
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

function primaryConfigPath(): string {
	return join(homedir(), ".pi", "agent", "bash-stuck-guard.json");
}

function configPaths(): string[] {
	const paths: string[] = [];
	const override = process.env.PI_BASH_GUARD_CONFIG;
	if (override) paths.push(override);
	paths.push(primaryConfigPath());
	paths.push(join(EXT_ROOT, "bash-stuck-guard.json"));
	paths.push(join(homedir(), ".pi", "bash-stuck-guard.json"));
	return [...new Set(paths)];
}

let primaryConfigInitAttempted = false;

/**
 * First-run provisioning: if the primary config file does not exist,
 * write the defaults there so the user has a single obvious file to edit.
 * Never overwrites an existing file (flag "wx"); env overrides still win
 * at runtime over whatever is written.
 */
function ensurePrimaryConfigExists(): void {
	if (primaryConfigInitAttempted || process.env.PI_BASH_GUARD_CONFIG) return;
	primaryConfigInitAttempted = true;
	const primary = primaryConfigPath();
	if (existsSync(primary)) return;
	try {
		writeFileSync(primary, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx" });
		debug(`initialized default config at ${primary}`);
	} catch {
		// Read-only home or a concurrent writer won the race: fall through
		// to the other candidates / built-in defaults silently.
	}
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

export function loadConfig(): GuardConfig {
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
