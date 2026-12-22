# Wave 1 Plan: Core Runtime Hot-Path Acceleration (P1, P2, P3, P4, P7)

Date: 2026-12-22
Spec: `docs/superpowers/specs/2026-12-22-wave1-core-hotpath-optimization-spec.md`

## Steps

1. Build baseline `dist/` and run `bench-wave1.mjs` to capture exact BEFORE metrics (P1 ms & IPC bytes, P2 ms, P3 ms, P4 upsert/search ms, P7 append/replay/query ms).
2. **P1** (`src/computer-use/telemetry.ts`, `src/computer-use/controller.ts`, `src/desktop/computer-use-service.ts`, `desktop/src/state/useDesktopWorkbench.ts`, `desktop/src/components/ComputerUseWorkspace.tsx`):
   - Single SHA-256 hash; reuse validated base64; optional `pngBytes?: Buffer`.
   - `getStatus({ includeFrameData?: boolean })` defaulting to `true`; push events pass `false`.
   - Check `unchanged` before full PNG decode in `ingestAgentFrame`.
   - Add `mergeComputerUseState` in Desktop state/UI.
3. **P2** (`src/pipeline/sections.ts`, `src/memory/cognitive-index.ts`, `src/agent/rule-files.ts`, `src/memory.ts`, `src/memory/memory-card-index.ts`, `src/agent/system-prompt.ts`, `src/plan/task-plan.ts`, `src/agent/main-loop.ts`):
   - O(1) running char counter in `buildRepoMapSection`.
   - `idx_kg_nodes_type` / `idx_kg_edges_relation_source` + cached `getAllSymbols()` keyed on write version & `PRAGMA data_version`.
   - Stamp-cached `loadMandatoryRuleFiles` without double `stat`.
   - `getMutationVersion()` + `WeakMap` prompt memory cache + static imports in `system-prompt.ts` & `main-loop.ts`.
   - Stamp-cached `loadWorkspaceTaskPlan` invalidated on `saveWorkspaceTaskPlan`.
4. **P3** (`src/agent-loop.ts`, `src/agent/bootstrap-initializer.ts`, `src/tools/subtask.ts`):
   - Remove redundant initial `buildDefaultRegistry`, guard `publishProcessLlmSession` & `RunTraceStore` writes for subagents.
   - Skip actor/mission/discovery/WAL/projection/metrics/dashboard/otel/sessionEnd/linkSessionGraph for subagents; pass `{ lightReadOnly: true }` to `memoryStore.init()`.
   - Hoist `loadRoleCatalog` in `runSubtask`.
5. **P4** (`src/memory/memory-card-index.ts`, `src/memory.ts`):
   - Explicit column lists, cached statements, transactional `upsertMany`, zero-copy `Float32Array` + norms, SQL sensitivity pushdown + `supersedes` check, O(K·N) MMR with precomputed tokens, single-tx touch.
6. **P7** (`src/memory/wal.ts`, `src/memory/projection-worker.ts`, `src/memory.ts`):
   - Fix `loadState()` crash recovery; serialize WAL ops; remove per-append `saveState()`, persist on `checkpoint()` & dirty `close()`.
   - Add `applyWALEntries()` batch replay & wire into `ProjectionWorker`.
   - Binary-search insert in `PersistedMemory.add()`, hoist query tokens/CJK grams in `getRelevant`/`getRelevantSync`, O(K·N) `mmrRerank`.
7. Add permanent property/invariant suite `tests/unit/perf-invariants-wave1.test.mjs`.
8. Rebuild (`npm run desktop:build`), check `node scripts/dep-layers.mjs --strict --strict-cycles`, run invariant + targeted + desktop + full unit tests, re-run `bench-wave1.mjs` for AFTER numbers, commit & push Wave 1.
