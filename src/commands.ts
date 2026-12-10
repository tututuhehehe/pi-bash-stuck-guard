/**
 * Special-command handling, in one place.
 *
 * Two kinds of deterministic rules (no classifier involved):
 *  1. Leading `sleep` durations shift the trigger later by the slept
 *     amount — an intentional `sleep 600` must not be judged at 90s
 *     mid-sleep. Only sleeps at the very start of the command count
 *     (`sleep 10 && make`, `sudo sleep 5m; ...`); a `while` loop's inner
 *     sleep returns 0 and is judged on the normal schedule.
 *  2. Commands that never terminate by design (`tail -f`, `watch`,
 *     `sleep infinity`) are exempt from monitoring entirely — asking a
 *     classifier about them is pointless; Esc / a background tool is the
 *     intended way to run them.
 *
 * Everything else (servers, polling loops, builds/tests) is NOT exempted
 * by regex — instead the classifier receives `commandHints` describing
 * the likely command class so it can judge with that context. The hint
 * patterns below are heuristic labels only; keep them narrow and put
 * surprising cases in the prompt (prompt.json) rather than growing this
 * list into a fragile command database.
 */

function sleepUnitMs(unit: string): number {
	switch (unit) {
		case "m":
			return 60_000;
		case "h":
			return 3_600_000;
		case "d":
			return 86_400_000;
		default:
			return 1_000; // "s" or bare number (seconds)
	}
}

export function parseInitialSleepMs(command: string): number {
	let rest = command.trim();
	let total = 0;
	const sleepRe = /^(?:sudo\s+)?sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b\s*(?:&&|;|$)/;
	for (;;) {
		const match = rest.match(sleepRe);
		if (!match) break;
		total += Number.parseFloat(match[1]) * sleepUnitMs(match[2] ?? "");
		rest = rest.slice(match[0].length).trim();
		if (!rest) break;
	}
	return total;
}

const NEVER_FINISH_RES: RegExp[] = [
	// tail -f / --follow anywhere (incl. pipelines): follows forever by design.
	/\btail\b[^|;&]*\s(?:-\w*f\w*|--follow(?:=\w+)?)\b/,
	// watch <command>: re-runs forever by design.
	/^\s*(?:sudo\s+)?watch\s+(?:-\w+\s+)*\S/,
	// sleep infinity (GNU): never returns.
	/^\s*(?:sudo\s+)?sleep\s+infinity\b/,
];

export function isNeverFinishCommand(command: string): boolean {
	return NEVER_FINISH_RES.some((re) => re.test(command));
}

interface HintPattern {
	re: RegExp;
	hint: string;
}

const HINT_PATTERNS: HintPattern[] = [
	{
		re: /(^|[;&|]\s*)(npm|pnpm|yarn|bun)\s+(run\s+)?dev\b|^\s*(?:sudo\s+)?(vite|next\s+dev)\b|docker\s+compose\s+up\b(?![^|;&]*\s(-d|--detach)\b)|python3?\s+-m\s+http\.server\b/,
		hint: "疑似前台开发服务：若输出显示已就绪在服务中可长等；若长时间无任何就绪输出则按卡死判断",
	},
	{
		re: /\b(while|until)\b[^|;&]*\b(curl|wget|nc)\b/,
		hint: "等待外部服务就绪的轮询循环：静默是预期行为，应给到最长等待档",
	},
	{
		re: /(^|[;&|]\s*)(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|install|ci)\b|^\s*make\b|\bcargo\s+(build|test)\b|\bgo\s+(test|build)\b|\bpytest\b|docker\s+(build|pull)\b/,
		hint: "构建/测试/安装类命令：耗时数分钟且长时间少输出很常见，倾向最长等待档，除非已明显停滞远超合理时长",
	},
	{
		re: /(^|[;&|]\s*)(ssh|psql|mysql|mongo|redis-cli)\b/,
		hint: "交互式客户端：静默可能是在等待连接或输入；若命令本应快速返回则按停滞判断",
	},
];

export function commandHints(command: string): string[] {
	const hints: string[] = [];
	for (const { re, hint } of HINT_PATTERNS) {
		if (re.test(command) && !hints.includes(hint)) hints.push(hint);
	}
	return hints;
}

export interface SpecialCommandInfo {
	initialSleepMs: number;
	neverFinish: boolean;
	hints: string[];
}

export function analyzeCommand(command: string): SpecialCommandInfo {
	return {
		initialSleepMs: parseInitialSleepMs(command),
		neverFinish: isNeverFinishCommand(command),
		hints: commandHints(command),
	};
}
