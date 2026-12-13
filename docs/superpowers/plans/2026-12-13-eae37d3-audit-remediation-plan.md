# Qling `eae37d3` Audit Remediation Plan

- **Spec**: `docs/superpowers/specs/2026-12-13-eae37d3-audit-remediation-spec.md`
- **Date**: 2026-12-13

## Implementation Steps

1. **P1 Persistence (`src/persistence/task-journal.ts`)**:
   - Cache `node:sqlite` import at module scope.
   - Wrap `ROLLBACK` in `try/catch` inside `commit()`.
   - Add `journalPool` with `statSync` identity validation, `process.once("exit", closeAllJournals)`, `QLING_JOURNAL_IDLE_MS` override, `"microtask"` eviction for Windows `os.tmpdir()` paths, and `30_000`ms `.unref()` timer otherwise.
2. **P2 Tool Abort Race (`src/tools/index.ts`)**:
   - Call `context?.signal?.throwIfAborted()` before `handler ??= await load()`.
3. **P2 Empty Catch Governance & ESM Bug**:
   - `src/commands/knowledge.ts`, `src/commands/storage.ts`, `src/commands/claude-style.ts`, `src/cli/bootstrap.ts`, `src/tools/bash.ts`, `src/tools/managed-command.ts`, `src/mcp/code-execution-bridge.ts`.
4. **P3 Dead Code**:
   - Remove `src/execution/recovery-metrics.ts` and `tests/unit/recovery-metrics.test.mjs`.
5. **Verification**:
   - Add `tests/unit/eae37d3-audit-remediation.test.mjs`.
   - Run `npm run build`, `node scripts/dep-layers.mjs --strict --strict-cycles`, full `tests/unit/**/*.test.mjs`, and empty-catch regex scan.
   - Commit and push to `origin/main`.
