# Changelog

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
