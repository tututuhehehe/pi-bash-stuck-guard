/**
 * bash-stuck-guard — Pi extension: interrupt likely-stuck bash commands.
 *
 * Pi's built-in bash tool has NO default timeout, so an unbounded command
 * (whole-disk `find /`, deadlocked `psql`, infinite loop) blocks the turn
 * forever (see earendil-works/pi#1335, #8857, #11674). This extension
 * replaces the `bash` tool: calls WITHOUT an explicit `timeout` are
 * monitored, and after `triggerMs` (default 90s, plus any leading `sleep`
 * duration) a classifier model judges whether the command is stuck and
 * picks a rung — kill now / wait / never — with a backup classifier, retry
 * rounds, and a default-deadline fallback. An explicit `timeout` opts out
 * completely. See README.md for the full spec.
 *
 * Layout (kept small and focused for maintenance):
 *   src/util.ts       paths, debug, string helpers
 *   src/config.ts     GuardConfig, JSON+env loading, first-run provisioning
 *   src/prompt.ts     load prompt.json (sole prompt source), criteria builder
 *   src/commands.ts   special-command rules: leading-sleep offset,
 *                     never-finish exemptions, classifier command hints
 *   src/run.ts        per-call run state, timers, kill scheduling,
 *                     structured kill result
 *   src/classifier.ts classify call (primary -> backup, raced timeouts)
 *                     and the trigger decision sequence
 *   index.ts          this file: tool registration + execution wrapper
 *
 * Config lives at ~/.pi/agent/bash-stuck-guard.json (auto-created with
 * defaults on first load). Env vars override JSON. The classifier prompt
 * lives only in prompt.json next to this file.
 */

import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onTrigger } from "./src/classifier.ts";
import { analyzeCommand } from "./src/commands.ts";
import { loadConfig } from "./src/config.ts";
import { activeRuns, buildKillResult, cleanupRun, type RunState } from "./src/run.ts";
import { MAX_TIMEOUT_MS, debug } from "./src/util.ts";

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
			` appears stuck and may interrupt it. Pass timeout to opt out of the check.` +
			` Run slow steps that need separate limits or retries as separate calls; if they must run together, pass a timeout for the whole command; use an available background tool for known long-running work.`,
		parameters: template.parameters,
		execute: async (toolCallId: string, params: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext) => {
			const builtin = createBashToolDefinition(ctx.cwd);
			const cfg = loadConfig();
			const special = analyzeCommand(params.command);

			// Explicit timeout = the model took responsibility. Fully opt out:
			// delegate untouched (built-in fixed timer applies as designed).
			// The same applies when the guard is disabled in config, or when
			// the command never terminates by design (tail -f, watch,
			// sleep infinity) and asking a classifier would be pointless.
			if (!cfg.enabled || params.timeout !== undefined || special.neverFinish) {
				if (special.neverFinish && cfg.enabled && params.timeout === undefined) {
					debug(`run ${toolCallId}: never-finish command exempt from guard`);
				}
				return builtin.execute(toolCallId, params, signal, onUpdate, ctx);
			}

			// Leading sleeps shift the trigger: an intentional `sleep 600`
			// is judged at 600s + triggerMs, not mid-sleep at triggerMs.
			// Simple literal `cd` steps and exact trivial segments
			// (`:`, `true`, six `set` forms, octal `umask`) before/
			// between those sleeps are skipped for this computation
			// only (see src/commands.ts); a sleep after any other
			// step earns no offset.
			const effectiveTriggerMs = Math.min(MAX_TIMEOUT_MS, cfg.triggerMs + special.initialSleepMs);
			if (special.initialSleepMs > 0) {
				debug(`run ${toolCallId}: leading sleep ${Math.round(special.initialSleepMs / 1000)}s offsets trigger to ${Math.round(effectiveTriggerMs / 1000)}s`);
			}

			const mine = new AbortController();
			const startedAt = Date.now();
			const run: RunState = {
				id: toolCallId,
				command: params.command,
				commandHints: special.hints,
				startedAt,
				triggerMs: effectiveTriggerMs,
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
				// Silence is measured from the end of the leading sleep
				// segment, not from command start.
				lastOutputAt: startedAt + special.initialSleepMs,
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
			}, effectiveTriggerMs);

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
					debug(`run ${toolCallId}: killed by guard (${run.killReason}) at ${elapsedSec}s`);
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
