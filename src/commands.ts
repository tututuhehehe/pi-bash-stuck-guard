/**
 * Special-command handling, in one place.
 *
 * Two kinds of deterministic rules (no classifier involved):
 *  1. Leading `sleep` durations shift the trigger later by the slept
 *     amount — an intentional `sleep 600` must not be judged at 90s
 *     mid-sleep. Only sleeps in the leading chain count (`sleep 10 &&
 *     make`, `sudo sleep 5m; ...`); simple literal `cd` steps in that
 *     chain are skipped for the computation only (`cd repo && cd sub &&
 *     sleep 120 && make`) — they are zero-time builtins, and the actual
 *     command is never rewritten. Three further exact whole-segment
 *     forms are likewise skipped for the timing computation only: bare
 *     `:`/`true`, six exact `set` forms (`-e`, `-u`, `-eu`, `-ue`,
 *     `-o pipefail`, `-euo pipefail`), and `umask` with a bare octal
 *     mask. Those timing-only segments do NOT widen the never-finish
 *     gate in (2) below (`set -eu; tail -f log` stays monitored). A `cd` whose argument is not a simple
 *     literal (command substitution `cd "$(prepare_dir)"`, a variable,
 *     globs, ...) breaks the chain, as does any other command: a sleep
 *     after another step (`A && sleep 120 && B`) earns no offset,
 *     because whole-call elapsed time cannot prove A ever finished.
 *     A `while` loop's inner sleep likewise returns 0 and is judged on
 *     the normal schedule.
 *  2. Commands that never terminate by design are exempt from
 *     monitoring entirely — asking a classifier about them is
 *     pointless; Esc / a background tool is the intended way to run
 *     them. `watch` and `sleep infinity` keep their standalone-only
 *     anchoring. A follow-mode `tail` is exempt only when it runs
 *     from the start: standalone, in the initial pipeline, or after
 *     nothing but trivial leading steps (simple literal `cd`, finite
 *     `sleep`). `A && tail -f log` is NOT exempt — A may never
 *     finish, so the later tail must not pre-exempt it.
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

/** Bare `cd` argument stops: separators, quotes, expansions, globs, redirections. */
const CD_BARE_STOP_CHARS = ";&|\"'`$()<>*?[{}";

/**
 * End index (exclusive) of one simple literal shell word at the start of
 * `input`, or null when the word is not a simple literal: command
 * substitution, `$`/backtick expansion, or an unterminated/empty quote.
 * Supported forms: a bare word (with `\\` escapes), a 'single-quoted'
 * word, or a "double-quoted" word containing no unescaped `$`/backtick.
 * This is a deliberately small recognizer for the leading-chain analysis
 * below — anything it does not recognize simply earns no offset.
 */
function parseCdArgEnd(input: string): number | null {
	if (!input) return null;
	const first = input[0];
	if (first === "'") {
		const close = input.indexOf("'", 1);
		return close > 1 ? close + 1 : null; // -1: unterminated; 1: empty ''
	}
	if (first === '"') {
		for (let i = 1; i < input.length; i++) {
			const ch = input[i]!;
			if (ch === "\\") {
				i++; // escaped char (incl. \" \$ \`) is literal, never a terminator
				continue;
			}
			if (ch === "$" || ch === "`") return null; // expansion, not a literal
			if (ch === '"') return i > 1 ? i + 1 : null; // 1: empty ""
		}
		return null;
	}
	let i = 0;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === "\\") {
			if (i + 1 >= input.length) return null;
			i += 2; // escaped char (e.g. `my\\ dir`) stays part of the word
			continue;
		}
		if (/\s/.test(ch) || CD_BARE_STOP_CHARS.includes(ch)) break;
		// `=` etc are literal filename characters here; the caller rejects
		// whatever follows the token, so a stray expansion/glob still fails.
		i++;
	}
	return i > 0 ? i : null;
}

/**
 * If `rest` (trimmed) starts with `cd <simple literal>` followed by `&&`
 * or `;`, return the trimmed remainder after that separator; else null.
 * Analysis only — the executed command is never rewritten.
 */
function consumeSimpleCdPrefix(rest: string): string | null {
	// Horizontal whitespace only: a newline ends the cd command (bare
	// `cd` goes home), it is not whitespace before the argument.
	const head = rest.match(/^cd[ \t]+/);
	if (!head) return null;
	const argEnd = parseCdArgEnd(rest.slice(head[0].length));
	if (argEnd === null) return null;
	const after = rest.slice(head[0].length + argEnd);
	const sep = after.match(/^[ \t]*(?:&&|;)/);
	if (!sep) return null;
	return after.slice(sep[0].length).trim();
}

/** True when a whole sequential segment is just `cd <simple literal>`. */
function isSimpleCdSegment(segment: string): boolean {
	const trimmed = segment.trim();
	const head = trimmed.match(/^cd[ \t]+/);
	if (!head) return false;
	const argEnd = parseCdArgEnd(trimmed.slice(head[0].length));
	if (argEnd === null) return false;
	return trimmed.slice(head[0].length + argEnd).trim() === "";
}

const FINITE_SLEEP_SEGMENT_RE = /^(?:sudo\s+)?sleep\s+\d+(?:\.\d+)?[smhd]?$/;

function isFiniteSleepSegment(segment: string): boolean {
	return FINITE_SLEEP_SEGMENT_RE.test(segment.trim());
}

/**
 * Exact whole-segment trivial steps accepted ONLY by the leading-sleep
 * timing chain — deliberately NOT by the never-finish gate below, whose
 * trivial set stays {simple literal `cd`, finite `sleep`}: deferring one
 * classification for a known sleep is a bounded error, exempting a whole
 * command forever is not. Forms: bare `:`/`true`; six exact `set` token
 * sequences; `umask` with a bare octal mask (`[0-7]{3}` or `0[0-7]{3}`).
 * Tokens are bare words (no quotes, expansions, extra flags/args, or
 * redirections) separated by spaces/tabs, and the segment must end at
 * `&&` or `;`. Anything else — `echo`, assignments, other `set` forms —
 * simply does not match and ends the chain (fail-safe: no offset).
 */
const EXACT_TRIVIAL_PREFIX_RE =
	/^(?:set[ \t]+(?:-euo[ \t]+pipefail|-o[ \t]+pipefail|-eu|-ue|-e|-u)|umask[ \t]+(?:0[0-7]{3}|[0-7]{3})|true|:)[ \t]*(?:&&|;)/;

function consumeExactTrivialPrefix(rest: string): string | null {
	const match = rest.match(EXACT_TRIVIAL_PREFIX_RE);
	if (!match) return null;
	return rest.slice(match[0].length).trim();
}

export function parseInitialSleepMs(command: string): number {
	let rest = command.trim();
	let total = 0;
	const sleepRe = /^(?:sudo\s+)?sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b\s*(?:&&|;|$)/;
	for (;;) {
		const match = rest.match(sleepRe);
		if (match) {
			total += Number.parseFloat(match[1]) * sleepUnitMs(match[2] ?? "");
			rest = rest.slice(match[0].length).trim();
			if (!rest) break;
			continue;
		}
		// Zero-time steps: skip a simple literal `cd` or an exact trivial
		// segment (`:`, `true`, the six `set` forms, octal `umask`) and
		// keep looking for a leading sleep. Any other command (echo,
		// an assignment, a dynamic cd, any other `set` form, ...) ends
		// the chain — a later sleep earns no offset.
		const afterSkip = consumeSimpleCdPrefix(rest) ?? consumeExactTrivialPrefix(rest);
		if (afterSkip === null) break;
		rest = afterSkip;
		if (!rest) break;
	}
	return total;
}

/**
 * Split on shell separators that appear outside quotes. This is NOT a
 * shell parser: it only tracks '...' / "..." quoting (with `\\` escapes
 * outside single quotes) so a separator inside a quoted path is not
 * mistaken for a command boundary. Anything fancier (subshells,
 * command substitution, case/loop bodies) is simply treated as plain
 * segment text, which fails safe: the segment is then neither a trivial
 * leading step nor a segment-start `tail`, so monitoring stays on.
 *   sequential: `&&`, `||`, `;`, newline
 *   pipeline:   `|`, `|&`
 */
function splitOutsideQuotes(command: string, mode: "sequential" | "pipeline"): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			current += ch;
			continue;
		}
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (mode === "sequential") {
			if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
				parts.push(current);
				current = "";
				i++;
				continue;
			}
			if (ch === ";" || ch === "\n") {
				parts.push(current);
				current = "";
				continue;
			}
		} else if (ch === "|") {
			parts.push(current);
			current = "";
			if (command[i + 1] === "&") i++; // |& (pipe stderr)
			continue;
		}
		current += ch;
	}
	parts.push(current);
	return parts;
}

/**
 * A pipeline segment that IS a `tail` command (segment-start, allowing a
 * subshell `(` and simple launch prefixes), capturing its argument text.
 * `echo tail -f` does not match: there tail is merely an argument.
 */
const TAIL_SEGMENT_RE =
	/^\s*(?:\(\s*)*(?:(?:sudo|time|command)\s+|env\s+(?:[A-Za-z_]\w*=\S+\s+)*|[A-Za-z_]\w*=\S+\s+)*(?:[\w.+/-]+\/)?tail\b([\s\S]*)$/;

function hasFollowFlag(args: string): boolean {
	for (const token of args.split(/\s+/)) {
		if (token === "--") break; // everything after -- is a filename
		if (token === "") continue;
		if (/^--follow(?:=\w+)?$/.test(token) || /^-\w*f\w*$/.test(token)) return true;
	}
	return false;
}

/**
 * Follow-mode tail exemption, narrowed to tails that run from the start:
 * walk sequential segments in order; a segment starting a follow-mode
 * `tail` (standalone or anywhere in its pipeline, which runs
 * concurrently) exempts the command, but only while every preceding
 * segment is trivial (simple literal `cd` or a finite `sleep`). The
 * first non-trivial segment ends the walk with no exemption, so
 * `A && tail -f log` stays monitored while A is still unfinished.
 */
function isTailFollowExempt(command: string): boolean {
	for (const segment of splitOutsideQuotes(command, "sequential")) {
		if (segment.trim() === "") continue;
		for (const part of splitOutsideQuotes(segment, "pipeline")) {
			const match = part.match(TAIL_SEGMENT_RE);
			if (match && hasFollowFlag(match[1] ?? "")) return true;
		}
		if (!isSimpleCdSegment(segment) && !isFiniteSleepSegment(segment)) return false;
	}
	return false;
}

const NEVER_FINISH_RES: RegExp[] = [
	// watch <command>: re-runs forever by design. (Standalone-anchored,
	// as before: `make && watch ls` is not exempt.)
	/^\s*(?:sudo\s+)?watch\s+(?:-\w+\s+)*\S/,
	// sleep infinity (GNU): never returns. (Standalone-anchored, as before.)
	/^\s*(?:sudo\s+)?sleep\s+infinity\b/,
];

export function isNeverFinishCommand(command: string): boolean {
	return isTailFollowExempt(command) || NEVER_FINISH_RES.some((re) => re.test(command));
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
