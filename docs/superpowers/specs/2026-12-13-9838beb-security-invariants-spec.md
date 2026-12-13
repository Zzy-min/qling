# Qling `9838beb` P0 Security & Liveness Invariants + Hot-Path / PBT Closure Spec

**Date:** 2026-12-13  
**Base Commit:** `9838beb`  
**Audit Source:** `qling_9838beb.html` ("Qling 9838beb 全仓深度审计与优化报告")

## 1. Scope & Goals

Remediate all verified P0 security and liveness invariant counterexamples (`I-1..I-5`, `I-7..I-12`), immediate repository hygiene bugs (`src/desktop/channel.ts` raw NUL bytes, `scripts/build-modules.mjs` `webhook-base` package ownership), `P9` hot-path completions (`TaskJournal` read statement caching + streaming `searchWithGitGrep`), and `P2` property-based testing (PBT) closure (`P7`/`P13` assertion strengthening + `P25–P29` + adversarial invariant regression suite).

### Out of Scope (Follow-up)
- Tier 2/3 product-surface slimming (`desktop/`, `tui/`, `dashboard-web/`)
- Multi-day P1 structural refactors (`P1–P8`, `P10`)

## 2. Verified Invariants & Designs

1. **`I-1` (`ee/src/state-lock.ts`) — Stale Lock Reclamation After `SIGKILL`**:
   - Write `owner.json` (`{ pid, token, startedAt }`) inside the lock directory upon `mkdirSync`.
   - On `EEXIST`, inspect `owner.json`: if `pid` is dead (`!isProcessAlive(pid)` via `process.kill(pid, 0)` returning `ESRCH`), or if `owner.json` is missing/corrupt past `orphanGraceMs` (default `500ms`), atomically reclaim via `renameSync(lock, tombstone)` + `rmSync(tombstone, { recursive: true, force: true })` and retry.
   - In `finally`, remove `owner.json` and `lock` only if owned by our `token`.

2. **`I-2` (`desktop/electron/attachment-guard.cjs`, `desktop/electron/main.cjs`) — Desktop Drop & Open Boundary**:
   - Extract pure guard helpers into `desktop/electron/attachment-guard.cjs`:
     - Expand `EXECUTABLE_OPEN_DENYLIST` with POSIX/macOS/Linux/script/archive suffixes (`.sh`, `.command`, `.app`, `.py`, `.jar`, `.desktop`, etc.) and check POSIX execute bits `(mode & 0o111) !== 0` on non-Windows.
     - Add `isSensitiveAttachmentPath(realPath)` blocking `.env*`, SSH keys, `.git/config`, `.git/hooks`, `.aws`, `.kube`, `/etc/passwd`, `C:\Windows\System32`, etc.
     - Add `isPathWithinAuthorizedRoots(realPath, roots)`.
   - In `qling:dialog:resolve-dropped-files`: filter sensitive paths, split into in-workspace vs outside-workspace, and require main-process `dialog.showMessageBox` confirmation before authorizing outside-workspace paths.

3. **`I-3` (`src/agent/tool-masking.ts`) — Git Read-Only Classifier Bypass**:
   - Reject `git` flags matching `/^-(?:o|O)/` (attached `-oout.txt`, `-Otouch`) and `/^--(?:output|open-files-in-pager|ext-diff|textconv)(?:=|$)/` in `isBashCommandReadOnly`.

4. **`I-4` (`src/guard/kill-switch.ts`) — `url_fetch` Side-Effect Classification**:
   - Remove `"url_fetch"` from unconditional `L0_TOOLS`.
   - Classify `"url_fetch"` as `L0_READ_ONLY` only for `GET`/`HEAD` (default `GET`), and `L2_EXTERNAL_SIDE_EFFECT` for `POST`/`PUT`/`PATCH`/`DELETE`/other methods so active KillSwitch blocks state-changing fetches.

5. **`I-5` + `P9` (`src/persistence/task-journal.ts`) — Sync `withJournal` Guard & Statement Cache**:
   - Statically forbid `PromiseLike` return values (`SyncOnly<T>`) and throw `TypeError` synchronously at runtime if `operation(journal)` returns a thenable (preventing premature DB handle close mid-`await`).
   - Route `events()`, `getRun()`, and `listRuns()` through `this.statement(sql)` cache. Preserve existing Windows `os.tmpdir()` idle policy (`0ms`) to prevent `EBUSY`.

6. **`I-7` (`src/utils/ssrf-guard.ts`) — IPv6 Transition IPv4-Embedding SSRF**:
   - Classify embedded IPv4 octets via `classifyIpv4` for `::ffff:0:0/96`, `::/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16` (6to4), and `2001:0000::/32` (Teredo).

7. **`I-8` (`src/channels/webhook-base.ts`) — Webhook DNS Pinning**:
   - Use `resolveSafeHttpUrl` + pinned `http.Agent`/`https.Agent` lookup (`pinnedAddress`/`family`, `servername` for TLS) in `WebhookBase.postPayload`, verify `sign()` does not alter hostname, and destroy agents in `finally`.

8. **`I-9` (`src/mcp/code-execution-bridge.ts`) — Sandbox ESM/Builtin/IPC Isolation**:
   - Expand `BLOCKED_MODULES` (`module`, `vm`, `inspector`, `process`, `v8`, `repl`, etc.) and check normalized bare names (`spec.split(/[?#]/, 1)[0].trim().replace(/^node:/, "")`).
   - Register synchronous `Module.registerHooks({ resolve })` alongside `Module._load` to block dynamic `await import("node:http" | ...)`.
   - Enforce `BLOCKED_MODULES` in `process.getBuiltinModule`, lock down `process.binding`/`process._linkedBinding`/`process.send`/`process.channel`.
   - Move NDJSON protocol off `process.stdout`/`process.stdin` onto Node's dedicated IPC channel (`stdio: ["ignore", "pipe", "pipe", "ipc"]`).

9. **`I-10` (`src/tools/scheduler.ts`, `src/agent/tool-orchestrator.ts`) — Batch Abort Propagation**:
   - Add `signal?: AbortSignal` to `ToolScheduleOptions` and pass `stop: () => Boolean(options.signal?.aborted)` to `TaskRunner.bounded`.
   - Thread `context.signal` from `executePreparedToolsScoped` and emit `TOOL_CANCELED` tool messages for any queued calls skipped on abort.

10. **`I-11` (`src/runtime-paths.ts`, `src/tools/write.ts`, `src/tools/patch.ts`) — Strict Sensitive & Dangerous Path Guards**:
    - Support `{ forceBlockSensitive?: boolean }` in `checkSensitiveWriteTarget` and pass `isSensitiveAlwaysBlocked(profile)` from both `write.ts` and `patch.ts` so `strict` ignores `QLING_ALLOW_SENSITIVE_WRITE=1`.
    - Block `/.git/config` and `/.git/hooks` in `checkSensitiveWriteTarget`.
    - Export `checkDangerousWritePath` (checking logical + physical realpath) from `src/runtime-paths.ts` and enforce it in both `write.ts` and `patch.ts`.

11. **`I-12` (`src/providers/stream-reader.ts`) — Universal SSE Frame Cap & Reader Cleanup**:
    - Apply the 8 MiB frame limit unconditionally across all providers.
    - Call `void reader.return?.().catch(() => {})` before `stream.destroy?.()` in `finally`.

12. **Hygiene & `P9` Search**:
    - Replace 5 raw `0x00` bytes in `src/desktop/channel.ts` with `\0` escapes.
    - Add `webhook-base` to the `channels` regex in `scripts/build-modules.mjs`.
    - Convert `searchWithGitGrep` in `src/tools/search.ts` to streaming `spawn` + `readline` with early `kill()` at `limit` and `fileGlob` pathspecs.

13. **PBT Closure (`tests/unit/property-fixed-bugs.test.mjs`, `tests/unit/audit-9838beb-invariants.test.mjs`)**:
    - Strengthen `P7` (genuine dangling symlink) and `P13` (use `refusals` counter), add `P25–P29`, and add full adversarial unit tests for `I-1..I-5`, `I-7..I-12`, hygiene, and `P9`.
