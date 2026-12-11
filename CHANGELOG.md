# Changelog

## [Unreleased]

- Leading-sleep offset now skips simple literal `cd` steps in the leading
  chain (`cd repo && cd sub && sleep 600`); dynamic `cd` forms and sleeps
  after other commands (`A && sleep 120 && B`) earn no offset.
- The leading chain also skips exact whole-segment `:`/`true`, six exact
  `set` forms (incl. `-o pipefail` / `-euo pipefail`), and `umask` with a
  bare octal mask — timing only; the never-finish gate is unchanged
  (`set -eu; tail -f log` stays monitored).
- A later follow-mode `tail` no longer exempts earlier steps:
  `A && tail -f log` stays monitored, while a follow-mode `tail` that
  runs from the start (standalone, initial pipeline, or after only
  trivial `cd`/finite-`sleep` steps) — and standalone `watch` /
  `sleep infinity` — remains exempt.
- The `bash` tool description now advises splitting slow steps that need
  separate limits/retries, timing the whole command when they must run
  together, and using an available background tool for known long-running
  work. Regression tests added under `tests/`.

## [0.1.1] - 2026-12-10

- English README is now the default; the Chinese version lives in `README.zh-CN.md`.

## [0.1.0] - 2026-12-10

Initial release.

- Monitors `bash` calls that have no explicit `timeout` parameter. After 90
  seconds of wall-clock runtime, a classifier model (default
  `opencode-go/jev-1.14`) judges whether the command appears stuck and picks
  a rung: kill now / wait 120s / wait 210s / wait 510s / never interrupt.
- Automatic fallback to a backup classifier (`gemini-decision-1` by
  default), retry rounds (2), and a default deadline (trigger + 300s) when
  all classifiers fail.
- Classifier prompt lives in `prompt.json` (single source of truth);
  settings live in `bash-stuck-guard.json` (primary copy at
  `~/.pi/agent/bash-stuck-guard.json`), re-read on every bash call.
- Explicit `timeout` parameters opt out completely; `bg_run` and other
  tools are not affected.
