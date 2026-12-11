/**
 * Regression tests for src/commands.ts special-command rules.
 *
 * Run with: node --test tests/commands.test.ts   (Node >= 22.18 / 24)
 *
 * Covered boundaries:
 *  - a leading finite sleep shifts the trigger (existing behavior);
 *  - simple literal `cd` steps before/between leading sleeps are skipped
 *    for the offset computation only (cd "$(...)", variables, globs and
 *    other commands break the chain);
 *  - a sleep after another command (A && sleep 120 && B) earns NO offset:
 *    whole-call elapsed time cannot prove A ever finished;
 *  - `A && tail -f log` is NOT exempt (A may never finish), while a
 *    standalone/pipeline `tail -f`, and one preceded only by trivial
 *    cd/finite-sleep steps, stays exempt; watch / sleep infinity keep
 *    their original standalone-only exemption.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isNeverFinishCommand, parseInitialSleepMs } from "../src/commands.ts";

const S = 1000;

describe("parseInitialSleepMs: existing leading-sleep behavior", () => {
	const cases: Array<[string, number]> = [
		["sleep 600", 600 * S],
		["sleep 10 && make", 10 * S],
		["sleep 10; make", 10 * S],
		["sudo sleep 5m; make", 300 * S],
		["sleep 1.5h", 5400 * S],
		["sleep 5 && sleep 10 && make", 15 * S],
		["make", 0],
		["make && sleep 120", 0],
		["while true; do sleep 10; done", 0],
		["sleep infinity", 0],
	];
	for (const [command, expected] of cases) {
		test(`${command} -> ${expected}ms`, () => {
			assert.equal(parseInitialSleepMs(command), expected);
		});
	}
});

describe("parseInitialSleepMs: simple literal cd prefix is skipped", () => {
	const cases: Array<[string, number]> = [
		["cd repo && sleep 120 && make", 120 * S],
		["cd repo && cd sub && sleep 120 && make", 120 * S],
		["cd ./repo && sleep 30 && make", 30 * S],
		["cd ../repo && sleep 30", 30 * S],
		["cd /tmp/work && sleep 30 && make", 30 * S],
		["cd ~/work && sleep 30", 30 * S],
		["cd repo-name_1.2 && sleep 5", 5 * S],
		['cd "my dir" && sleep 120 && make', 120 * S],
		["cd 'my dir' && sleep 120", 120 * S],
		[`cd "my dir" && cd 'sub dir' && sleep 60 && make`, 60 * S],
		["cd repo; sleep 10 && make", 10 * S],
		["cd repo&&sleep 10", 10 * S],
		[String.raw`cd my\ dir && sleep 10`, 10 * S],
		// Separators inside a quoted path are not command boundaries.
		['cd "a && b" && sleep 120 && make', 120 * S],
		["cd 'a; b' && sleep 5", 5 * S],
		// cd steps interleaved with leading sleeps: all finite sleeps count.
		["cd repo && sleep 10 && cd sub && sleep 20 && make", 30 * S],
		["cd\trepo && sleep 10 && make", 10 * S],
		// A newline AFTER && is a valid continuation and still counts.
		["cd repo &&\nsleep 10 && make", 10 * S],
		["sleep 10 && cd repo && sleep 20 && make", 30 * S],
		["cd repo && sudo sleep 5m && make", 300 * S],
	];
	for (const [command, expected] of cases) {
		test(`${command} -> ${expected}ms`, () => {
			assert.equal(parseInitialSleepMs(command), expected);
		});
	}
});

describe("parseInitialSleepMs: exact trivial segments are skipped (timing only)", () => {
	const cases: Array<[string, number]> = [
		// Supervisor acceptance example: set + umask + quoted cd + sleeps
		// around a bare `:` all accumulate.
		['set -eu; umask 022; cd "my repo" && sleep 5 && : && sleep 2', 7 * S],
		// The six exact `set` forms (bare tokens, spaces/tabs between).
		["set -e && sleep 10", 10 * S],
		["set -u && sleep 10", 10 * S],
		["set -eu && sleep 10", 10 * S],
		["set -ue && sleep 10", 10 * S],
		["set -o pipefail && sleep 30", 30 * S],
		["set -euo pipefail; sleep 30", 30 * S],
		["set -e&&sleep 10", 10 * S],
		["umask 022&&sleep 10", 10 * S],
		["set\t-eu  &&  sleep 10", 10 * S],
		// Bare `true` / `:` (no arguments).
		["true && sleep 10", 10 * S],
		["true; sleep 10", 10 * S],
		["true&&sleep 10", 10 * S],
		[": && sleep 10", 10 * S],
		[":; sleep 10", 10 * S],
		[":&&sleep 10", 10 * S],
		// `umask` with a bare octal mask (3 digits, or 0 + 3 digits).
		["umask 022 && sleep 10", 10 * S],
		["umask 0022 && sleep 10", 10 * S],
		["umask 777 && sleep 10", 10 * S],
		["umask 0777 && sleep 10", 10 * S],
		// Exact trivial segments may interleave with leading sleeps.
		["sleep 5 && set -e && sleep 5 && : && sleep 5", 15 * S],
		["set -eu && sleep 5 && umask 022 && sleep 5", 10 * S],
	];
	for (const [command, expected] of cases) {
		test(`${command} -> ${expected}ms`, () => {
			assert.equal(parseInitialSleepMs(command), expected);
		});
	}
});

describe("parseInitialSleepMs: non-exact trivial lookalikes earn no offset", () => {
	const cases: Array<[string, string]> = [
		["set -x; sleep 30", "set -x not in exact list"],
		["set -o; sleep 30", "set -o alone"],
		["set; sleep 30", "bare set"],
		["set -e -u; sleep 30", "two clusters"],
		["set -o pipefail -e; sleep 30", "pipefail then -e order"],
		["set -euo pipefail extra; sleep 30", "extra token after pipefail"],
		['set "-e"; sleep 30', "quoted set flag"],
		["set -e >/dev/null; sleep 30", "redirection after set"],
		["set -euo pipefail\nsleep 30", "bare newline after set segment"],
		["umask; sleep 30", "bare umask"],
		["umask 88; sleep 30", "non-octal mask"],
		["umask 2222; sleep 30", "four digits without leading 0"],
		["umask 0o22; sleep 30", "0o prefix"],
		["umask '022'; sleep 30", "quoted mask"],
		["umask 022 extra; sleep 30", "extra token after mask"],
		["true --help; sleep 30", "true with argument"],
		["truex; sleep 30", "command named truex"],
		[":foo; sleep 30", "colon attached to word"],
		["time true && sleep 30", "time wrapper not recognized"],
		["command set -e && sleep 30", "command wrapper not recognized"],
		["true >/dev/null; sleep 30", "true with redirection"],
		["true || sleep 30", "or-separator does not join the chain"],
		// Categories the adjudication rejected outright, however common:
		["false; sleep 30", "false excluded (short-circuit semantics)"],
		["export FOO=1; sleep 30", "export assignment"],
		["FOO=1; sleep 30", "standalone assignment"],
		["FOO=1 sleep 30", "assignment prefix attached to sleep"],
		["echo ready; sleep 30", "echo"],
		["date; sleep 30", "date"],
		["date '+%T'; sleep 30", "date with format"],
		["pwd; sleep 30", "pwd"],
		["printf '%s' x; sleep 30", "printf"],
		["shopt -s nullglob; sleep 30", "shopt"],
		["unset FOO; sleep 30", "unset"],
		["hash -r; sleep 30", "hash"],
		["pushd repo; sleep 30", "pushd"],
		["popd; sleep 30", "popd"],
		["dirs; sleep 30", "dirs"],
	];
	for (const [command, label] of cases) {
		test(`${label}: ${command} -> 0ms`, () => {
			assert.equal(parseInitialSleepMs(command), 0);
		});
	}

	test("sleep 2 && echo ready && sleep 30 -> only the first 2s", () => {
		assert.equal(parseInitialSleepMs("sleep 2 && echo ready && sleep 30"), 2 * S);
	});
	test("sleep 5 && set -x && sleep 30 -> only the first 5s", () => {
		assert.equal(parseInitialSleepMs("sleep 5 && set -x && sleep 30"), 5 * S);
	});
	test("set -e && sleep 5 && echo x && sleep 30 -> only the first 5s", () => {
		assert.equal(parseInitialSleepMs("set -e && sleep 5 && echo x && sleep 30"), 5 * S);
	});
});

describe("parseInitialSleepMs: dynamic or non-trivial prefixes earn no offset", () => {
	const cases: Array<[string, string]> = [
		// Command substitution / variable / backtick cd is not a literal:
		// the substitution itself could consume the time.
		['cd "$(prepare_dir)" && sleep 120 && make', "cmdsub-quoted"],
		["cd $(prepare_dir) && sleep 120", "cmdsub-bare"],
		['cd "$WORK_DIR" && sleep 120', "variable"],
		['cd "$WORK_DIR/sub" && sleep 120', "variable-subdir"],
		["cd `pwd` && sleep 120", "backtick"],
		["cd $(pwd) && sleep 120", "cmdsub-pwd"],
		['cd repo && cd "$(prepare_dir)" && sleep 120', "second cd dynamic"],
		// Glob / empty / multi-arg cd: not a simple literal path.
		["cd repo* && sleep 120", "glob"],
		['cd "" && sleep 120', "empty quoted path"],
		["cd repo extra && sleep 120", "two args"],
		// Another command before the sleep breaks the chain, even after cd:
		// a middle sleep must not pre-spend its duration on earlier steps.
		["echo starting && sleep 120 && make", "echo then sleep"],
		["make build && sleep 120 && make test", "A && sleep && B"],
		["cd repo && echo starting && sleep 120", "cd, echo, sleep"],
		["cd repo && make && sleep 120", "cd, make, sleep"],
		// Control flow, subshells, env assignments, || are not a simple chain.
		["cd repo && while true; do sleep 120; done", "while after cd"],
		["cd repo && for i in 1 2; do sleep 120; done", "for after cd"],
		["(cd repo && sleep 120)", "subshell"],
		["cd repo && (sleep 120)", "parenthesized sleep"],
		["if cd repo; then sleep 120; fi", "if branch"],
		["FOO=bar cd repo && sleep 120", "env assignment prefix"],
		["cd repo || sleep 120", "or branch"],
		["sudo cd repo && sleep 120", "sudo cd"],
		// A newline is a command boundary, not horizontal whitespace:
		// `cd\nrepo` is a bare cd (home) followed by a `repo` command,
		// and `cd repo\n&& ...` is not even valid bash.
		["cd\nrepo && sleep 120 && make", "newline before cd argument"],
		["cd repo\n&& sleep 10", "newline before &&"],
	];
	for (const [command, label] of cases) {
		test(`${label}: ${command} -> 0ms`, () => {
			assert.equal(parseInitialSleepMs(command), 0);
		});
	}

	test("a finite sleep before a dynamic cd still counts, the one after does not", () => {
		assert.equal(parseInitialSleepMs('sleep 10 && cd "$(prepare_dir)" && sleep 120 && make'), 10 * S);
	});
});

describe("isNeverFinishCommand: standalone exemptions retained", () => {
	const cases: string[] = [
		"tail -f log",
		"tail --follow log",
		"tail --follow=descriptor log",
		"tail -n 5 -f log",
		"sudo tail -f log",
		"time tail -f log",
		"/usr/bin/tail -f log",
		"FOO=1 tail -f log",
		"(tail -f log)",
		'cd "a && b" && tail -f log',
		"tail -f log | grep error",
		// Pipeline: tail runs concurrently with its producer, from the start.
		"producer 2>&1 | tail -f build.log",
		// Preceded only by zero-time cd or finite sleep steps.
		"cd repo && tail -f log",
		"cd repo && cd sub && tail -f log",
		'cd "my dir" && tail -f log',
		"sleep 10 && tail -f log",
		// watch / sleep infinity standalone forms (original anchoring).
		"watch ls",
		"watch -n 2 ls",
		"sudo watch ls",
		"sleep infinity",
		"sudo sleep infinity",
	];
	for (const command of cases) {
		test(`${command} -> exempt`, () => {
			assert.equal(isNeverFinishCommand(command), true);
		});
	}
});

describe("isNeverFinishCommand: later tail must not exempt earlier steps", () => {
	const cases: Array<[string, string]> = [
		["make && tail -f log", "A && tail -f"],
		["make build && tail -f log", "build && tail -f"],
		["echo starting; tail -f log", "A; tail -f"],
		["false || tail -f log", "A || tail -f"],
		["make && sleep 10 && tail -f log", "trivial step is not enough after make"],
		["cd repo && make && tail -f log", "cd then make then tail"],
		["producer | grep x && tail -f log", "pipeline then && tail"],
		["make && producer | tail -f log", "A && pipeline-to-tail"],
		['cd "$(prepare_dir)" && tail -f log', "dynamic cd before tail"],
		["(make && tail -f log)", "subshell"],
		// tail merely mentioned as an argument is not a tail command.
		["echo tail -f", "echo argument"],
		['echo "x | tail -f"', "quoted pipe+tail argument"],
		// Pre-existing non-exemptions stay non-exempt.
		["make && watch ls", "watch after make"],
		["make && sleep infinity", "sleep infinity after make"],
		["tail -n 5 log", "tail without follow"],
		["sleep 120", "finite sleep"],
		["make test", "ordinary command"],
		// Timing-only trivial segments must NOT widen the exemption gate:
		// deferring one check is bounded, exempting forever is not.
		["set -eu; tail -f log", "set before tail"],
		["set -e; tail -f log", "set -e before tail"],
		["set -u; tail -f log", "set -u before tail"],
		["set -ue; tail -f log", "set -ue before tail"],
		["set -o pipefail; tail -f log", "set -o pipefail before tail"],
		["set -euo pipefail; tail -f log", "set pipefail before tail"],
		[": && tail -f log", "colon before tail"],
		["true && tail -f log", "true before tail"],
		["umask 022 && tail -f log", "umask before tail"],
	];
	for (const [command, label] of cases) {
		test(`${label}: ${command} -> not exempt`, () => {
			assert.equal(isNeverFinishCommand(command), false);
		});
	}
});
