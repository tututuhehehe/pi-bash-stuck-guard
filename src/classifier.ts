import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GuardConfig, ModelRef } from "./config.ts";
import { loadConfig } from "./config.ts";
import { buildCriteria, loadPrompt } from "./prompt.ts";
import { interruptibleSleep, scheduleKill, type RunState } from "./run.ts";
import { debug, lastLines, truncateMiddle } from "./util.ts";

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

	// The prompt comes solely from prompt.json. Missing/invalid prompt
	// means classification is unavailable (not a stale embedded copy).
	const prompt = loadPrompt();
	if (!prompt) return null;
	debug(`run ${run.id}: using prompt.json instructions (${prompt.instructions.length} chars) for ${target.provider}/${target.model}`);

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
		commandHints: run.commandHints.length > 0 ? run.commandHints : null,
	};
	if (run.commandHints.length > 0) debug(`run ${run.id}: command hints: ${run.commandHints.join(" | ")}`);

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

export async function onTrigger(run: RunState, ctx: ExtensionContext): Promise<void> {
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
