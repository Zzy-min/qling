# Qling `9838beb` Security & Liveness Invariants Implementation Plan

**Spec:** [2026-12-13-9838beb-security-invariants-spec.md](../specs/2026-12-13-9838beb-security-invariants-spec.md)

## File Changes

1. `ee/src/state-lock.ts` (`I-1`): Owner metadata + dead-PID/aged-orphan atomic tombstone reclamation + token-verified cleanup.
2. `desktop/electron/attachment-guard.cjs` + `desktop/electron/main.cjs` (`I-2`): Extended executable denylist (POSIX suffixes + execute bit), sensitive drop path rejection, authorized workspace root tracking + main-process `showMessageBox` confirmation for out-of-workspace drops.
3. `src/agent/tool-masking.ts` (`I-3`): Reject `-o*`, `-O*`, `--output*`, `--open-files-in-pager*`, `--ext-diff*`, `--textconv*` in `isBashCommandReadOnly`.
4. `src/guard/kill-switch.ts` (`I-4`): Method-aware `url_fetch` tiering (`GET`/`HEAD` -> `L0_READ_ONLY`, mutating methods -> `L2_EXTERNAL_SIDE_EFFECT`).
5. `src/persistence/task-journal.ts` (`I-5`, `P9`): Reject `PromiseLike` callbacks synchronously in `withJournal`; cache statements in `events()`, `getRun()`, `listRuns()`.
6. `src/utils/ssrf-guard.ts` (`I-7`): Classify embedded IPv4 in `::/96`, `::ffff:0:0/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16`, `2001:0000::/32`.
7. `src/channels/webhook-base.ts` (`I-8`): Pin DNS resolution via `resolveSafeHttpUrl` + pinned `http.Agent`/`https.Agent` in `postPayload`.
8. `src/mcp/code-execution-bridge.ts` (`I-9`): `Module.registerHooks` ESM blocking, expanded `BLOCKED_MODULES` + `getBuiltinModule` + binding lockdown, dedicated IPC channel (`stdio: ["ignore", "pipe", "pipe", "ipc"]`).
9. `src/tools/scheduler.ts` + `src/agent/tool-orchestrator.ts` (`I-10`): Propagate `AbortSignal` into `runBoundedToolBatch` and emit `TOOL_CANCELED` for un-dispatched queued calls.
10. `src/runtime-paths.ts` + `src/tools/write.ts` + `src/tools/patch.ts` (`I-11`): `forceBlockSensitive` for `strict` profile, block `.git/config` & `.git/hooks`, shared physical-path-aware `checkDangerousWritePath`.
11. `src/providers/stream-reader.ts` (`I-12`): Universal 8 MiB frame limit + `reader.return?.()` before `stream.destroy?.()`.
12. `src/desktop/channel.ts`: Replace 5 raw `0x00` bytes with `\0`.
13. `scripts/build-modules.mjs`: Add `webhook-base` to `channels` package regex.
14. `src/tools/search.ts` (`P9`): Streaming `spawn("git", ...)` + `readline` + early `kill()` in `searchWithGitGrep`.
15. `tests/unit/property-fixed-bugs.test.mjs` + `tests/unit/audit-9838beb-invariants.test.mjs`: Strengthen `P7`/`P13`, add `P25–P29`, and test all `I-1..I-5`, `I-7..I-12`, hygiene, and `P9` behaviors.

## Verification

- `$env:NODE_OPTIONS='--max-old-space-size=4096'; npm run build`
- `node scripts/build-modules.mjs`
- `npm run ee:build` (verify script in `package.json`)
- `node scripts/dep-layers.mjs --strict --strict-cycles` (`0` forbidden edges, `0` SCC cycles)
- `node --test tests/unit/audit-9838beb-invariants.test.mjs tests/unit/property-fixed-bugs.test.mjs tests/unit/audit-boundaries.test.mjs tests/unit/audit-hot-paths.test.mjs`
- `npm run desktop:test`
- Full `node --test tests/unit/*.test.mjs`
- `git diff --numstat src/desktop/channel.ts` confirms non-binary diff.
