# Changelog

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
