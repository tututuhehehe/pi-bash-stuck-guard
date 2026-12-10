import { open } from "node:fs/promises";
import { debug } from "./util.ts";

export type KillReason = "classifier" | "default-timeout";
export type AbortSource = "user" | KillReason;

export interface RunState {
	id: string;
	command: string;
	commandHints: string[];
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

export const activeRuns = new Map<string, RunState>();

/** Idempotent teardown: clears timers, wakes sleepers, cancels in-flight classification. */
export function cleanupRun(run: RunState): void {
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

/** Sleep that cleanupRun() can wake immediately. */
export function interruptibleSleep(run: RunState, ms: number): Promise<void> {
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

export function killMessage(reason: KillReason, elapsedSec: number): string {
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

export function scheduleKill(run: RunState, delayMs: number, reason: KillReason): void {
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

/**
 * Build the isError result returned when the guard kills a command.
 * Display text keeps the built-in "[Showing last … Full output: path]"
 * suffix (useful for the model). The structured output mirrors the
 * built-in `readFullOutput(1MiB)` semantics exactly:
 * - file <= 1MiB: output is the complete content, truncated=false, and NO
 *   full_output_path/full_output_error fields are emitted;
 * - file > 1MiB: head+tail halves around an omission marker,
 *   truncated=true, and full_output_path is emitted;
 * - no file: the stripped display text (retained tail), truncated only
 *   if the temp-file save failed and bytes are actually missing.
 */
export async function buildKillResult(run: RunState, partialDisplay: string, elapsedSec: number, reason: KillReason): Promise<any> {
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
