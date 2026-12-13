# Qling `eae37d3` Audit Remediation Spec

- **Date**: 2026-12-13
- **Audit Baseline**: `eae37d3` (`c:\Users\Lenovo\OneDrive\Desktop\qling_eae37d3.html`)

## 1. Premise Corrections Verified in Source

1. **`src/guard/mxc-sandbox-adapter.ts:91-119`**: Already caches Docker daemon probes with `DOCKER_DAEMON_PROBE_TTL_MS = 30_000` keyed by `binaryPath + DOCKER_HOST + DOCKER_CONTEXT`. No duplicate cache added.
2. **`src/lsp/ts-service.ts`**: `ts.LanguageServiceHost` (`fileExists`, `readFile`, `getScriptVersion`, `getScriptSnapshot`) is a synchronous interface mandated by TypeScript's `ts.createLanguageService(host)` and cannot be made async.
3. **ESM Bug Found During Inspection**: `src/commands/knowledge.ts:23` calls `require("os").homedir()` inside an ESM module (throws `ReferenceError: require is not defined`), even though `homedir` is already imported on line 8.

## 2. Targeted Fixes (P1 / P2 / P3)

- **P1 (`src/persistence/task-journal.ts`)**:
  - Hoist `node:sqlite` `createRequire` loader to module scope.
  - Guard `this.db.exec("ROLLBACK")` inside `commit()` catch block so SQLite auto-rollback errors (e.g. `SQLITE_FULL` / I/O failure) never mask the root error.
  - Add a Windows-safe process-level connection pool for `withJournal()` (`closeJournal`, `closeAllJournals`, `getJournalPoolStats`), validating file identity (`dev:ino`) and using microtask eviction on Windows `os.tmpdir()` (or `QLING_JOURNAL_IDLE_MS`) so tests can delete temp directories without `EBUSY`.
- **P2 (`src/tools/index.ts`)**:
  - Check `context?.signal?.throwIfAborted()` *before* `await load()` inside `lazy()` so aborted tool calls never trigger dynamic `import()`.
- **P2 (Empty `catch {}` Governance)**:
  - Eliminate all bare empty `catch {}` blocks in `src/`:
    - `src/commands/knowledge.ts`: fix `homedir()` ESM bug, warn on disk save/add/search failures (ignoring `ENOENT` only where appropriate).
    - `src/commands/storage.ts`: ignore only `ENOENT`, log warnings for other filesystem errors.
    - `src/commands/claude-style.ts`: surface `/diff full` failure reason via `context.writeLine`.
    - `src/cli/bootstrap.ts`: warn on non-`ENOENT` secret scan skip.
    - Best-effort cleanup/hardening catches (`src/tools/bash.ts`, `src/tools/managed-command.ts`, `src/mcp/code-execution-bridge.ts`): document intent inside catch block.
- **P3 (Dead Code)**:
  - Retire unreferenced `src/execution/recovery-metrics.ts` and its unit test `tests/unit/recovery-metrics.test.mjs`.
