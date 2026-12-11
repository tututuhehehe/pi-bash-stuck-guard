# pi-bash-stuck-guard

English | [简体中文](README.zh-CN.md)

A Pi extension that watches `bash` commands **without an explicit `timeout`**. When a command has been running for over 90 seconds, a classifier model (Jev by default) judges whether it is stuck and decides whether to interrupt it now, wait a bit longer, or let it run. This prevents commands like `find /`, infinite loops, or waiting on a service that will never respond from blocking the conversation forever.

Commands that pass an explicit `timeout` are completely unaffected; other tools such as `bg_run` are out of scope.

## Install

```bash
# Option 1: npm
pi install npm:pi-bash-stuck-guard

# Option 2: GitHub repository
pi install git:github.com/tututuhehehe/pi-bash-stuck-guard
```

Restart Pi (or run `/reload`) after installing. Do not install this together with other extensions that also take over the `bash` tool (e.g. `pi-bg-bash`).

Prerequisite: your provider must be able to call a classifier model. Defaults are `opencode-go/jev-1.14` (primary) and `opencode-go/gemini-decision-1` (backup); change them in the config file below.

## Configuration

The config file lives at `~/.pi/agent/bash-stuck-guard.json` and is **auto-created with defaults on first startup** — no manual setup needed. Edits take effect on the next command; no restart required.

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable/disable monitoring |
| `triggerMs` | `90000` | Runtime after which the classifier is consulted (ms) |
| `classifyTimeoutMs` | `5000` | Timeout for a single classifier call (ms) |
| `retryDelayMs` | `30000` | Wait between rounds after primary and backup both fail |
| `maxRounds` | `2` | Max rounds (each round = primary + backup, one call each) |
| `confidenceMin` | `0.5` | Verdicts below this confidence count as failures and fall through to the backup |
| `defaultWaitMs` | `300000` | If every classifier attempt fails, kill this long after the trigger point |
| `waitsMs.wait_120` | `120000` | Wait duration of the first "wait longer" option |
| `waitsMs.wait_210` | `210000` | Second option |
| `waitsMs.wait_510` | `510000` | Third option |
| `classifier.provider/model` | `opencode-go` / `jev-1.14` | Primary classifier (change the model here) |
| `backupClassifier.provider/model` | `opencode-go` / `gemini-decision-1` | Backup classifier; set to `null` to disable |

Precedence: environment variables > config file > built-in defaults. Common env overrides: `PI_BASH_GUARD=0` (disable), `PI_BASH_GUARD_TRIGGER_MS`, `PI_BASH_GUARD_CLASSIFY_TIMEOUT_MS`, `PI_BASH_GUARD_RETRY_DELAY_MS`, `PI_BASH_GUARD_MAX_ROUNDS`, `PI_BASH_GUARD_DEFAULT_WAIT_MS`, `PI_BASH_GUARD_CLASSIFIER_PROVIDER/MODEL`, `PI_BASH_GUARD_BACKUP_CLASSIFIER_PROVIDER/MODEL`. Debug logging: `PI_BASH_GUARD_DEBUG=1`.

The full classifier prompt lives in `prompt.json` inside the extension folder (single source of truth — just edit the text and the next classification uses it; if the file is broken, classification fails safe to the default deadline instead of crashing).

## Behavior

- Once a command passes the trigger point, the classifier picks one option:
  - **Kill now**;
  - wait 120 / 210 / 510 seconds, then kill only if it still hasn't finished (finishing on its own in the meantime counts as success — nothing happens);
  - never interrupt, let it run to completion (only appropriate with clear evidence that it is a healthy long-running service).
- If the primary classifier times out, errors, or is under-confident, it immediately falls through to the backup. After all rounds fail, the command is killed at trigger + `defaultWaitMs`.
- When a command is killed, the tool result tells the agent it ran too long and may be stuck, to reflect on its scope — and to simply re-run it with an explicit `timeout` if the runtime was legitimate (a timeout opts out of this guard).
- Special cases: a leading `sleep` (e.g. `sleep 600`, `sleep 10 && make`) shifts the trigger later by the slept amount, so intentional waiting is not judged mid-sleep — simple literal `cd` steps in that leading chain are skipped for the computation (`cd repo && cd sub && sleep 600`) — as are three further exact whole-segment forms: bare `:`/`true`, six exact `set` forms (`-e`, `-u`, `-eu`, `-ue`, `-o pipefail`, `-euo pipefail`), and `umask` with a bare octal mask. Those timing-only forms do not widen the never-finish exemption (`set -eu; tail -f log` stays monitored), but a dynamic `cd "$(...)"` or any other preceding command (`echo`, assignments, other `set` forms, ...) breaks the chain, and a `while` loop containing `sleep` is judged on the normal schedule. In particular, a middle sleep (`A && sleep 120 && B`) shifts nothing: whole-call elapsed time cannot prove A ever finished, so run slow steps that need separate limits or retries separately, or give the whole command a `timeout`. Commands that never finish by design are exempt from monitoring entirely when they run from the start: a follow-mode `tail` standalone, in the initial pipeline, or after nothing but trivial `cd`/finite-`sleep` steps; `watch` and `sleep infinity` at the very start. A later `tail -f` does not exempt earlier steps (`A && tail -f log` stays monitored while A may still be unfinished). Server/build/test/polling-style commands are labeled with hints in the classifier state so the verdict accounts for their normal runtime and output patterns.

## Uninstall

```bash
pi remove npm:pi-bash-stuck-guard   # npm install
# or delete ~/.pi/agent/extensions/bash-stuck-guard/ (manual install)
```

Setting `enabled: false` in the config also disables it temporarily.

## License

MIT
