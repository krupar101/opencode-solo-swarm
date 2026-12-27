# Changelog

## 1.2.1 — 2026-12-27

- **Fixed `/soloswarm pause` mid-turn behavior:** Previously `/soloswarm pause` only paused OpenCode's outer `/goal` loop between turns, allowing an active Orchestrator turn to keep draining queued subagents or launch a new subagent right after the current worker finished. Now `/soloswarm pause` sets a plugin-level pause gate that:
  1. Immediately cancels not-yet-started queued subagents for that session branch (while letting the active worker finish its edits cleanly).
  2. Blocks any new mid-turn `subagent` launches and injects a `[SOLO-SWARM PAUSED]` system note so the Orchestrator wraps up cleanly.
  3. Surfaces `PAUSED` state in `/soloswarm status` and clears cleanly on `/soloswarm resume`.
- Added unit test coverage verifying active-worker completion, queued-worker cancellation, mid-turn dispatch blocking, context notice, and clean resume.

## 1.2.0 — 2026-12-27

- Added **soft-failure detection** for `fail-fast` waves via a lightweight `SOLO_SWARM_STATUS: OK | FAILED <reason> | BLOCKED <reason>` report convention: when a child session exits cleanly at the session layer yet reports `FAILED` or `BLOCKED`, remaining queued specialists in that same parent wave are automatically skipped. Scans only visible assistant `text` blocks (ignoring `reasoning` blocks) and evaluates the final status line to prevent false positives.
- Added explicit **fresh on-disk inspection** guidance to every dynamic specialist persona and the Orchestrator prompt so downstream specialists in dependent waves always verify current files, symbols, and `git status`/`diff` instead of relying on pre-wave assumptions.
- Added `node:test` unit tests covering soft-failure parsing, reasoning-block exclusion, last-line precedence, and end-to-end mid-wave soft-failure halting.

## 1.1.0 — 2026-12-27

- Added **fail-fast mid-wave dependency guarding** (default `fail-fast` policy): if an earlier specialist in a wave throws, aborts, or finishes with a failed child session outcome (`failed` / `error` / `aborted`), remaining queued specialists in that same parent wave are automatically skipped with a clear upstream error message so dependent tasks never run on broken state. Unrelated sessions sharing the GPU queue are unaffected.
- Added `/soloswarm mode fail-fast | continue` subcommand (and `createPlugin({ failureMode })` option) plus `Wave failure policy` reporting in `/soloswarm status`.
- Polished `README.md`: removed stale "(once published to npm)" note, clarified reload wording ("workspace/plugin instance"), and documented dependent waves & mid-wave failure handling.
- Expanded `node:test` coverage (`7` tests) covering child failure detection, fail-fast wave halting, cross-session queue isolation, and `continue` mode.

## 1.0.0 — 2026-12-27

- Initial public release of `opencode-solo-swarm` (`/soloswarm`).
- Dynamic ephemeral specialist resolution onto OpenCode's native `general` subagent (zero predefined `.md` agent files).
- Strict abort-aware 1-at-a-time FIFO queue for single-GPU local models and rate-limited APIs.
- Anchored specialist personas across compactions and native `/goal` lifecycle commands (`on`, `off`, `status`, `pause`, `resume`, `clear`).
- Instant non-blocking plugin disposal on `opencode reload` and full `node:test` coverage.
