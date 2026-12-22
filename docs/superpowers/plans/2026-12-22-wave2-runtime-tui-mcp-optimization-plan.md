# Wave 2 Plan: Runtime Servers, MCP & TUI Acceleration (P5, P6, P8, NEW-2)

Date: 2026-12-22
Spec: `docs/superpowers/specs/2026-12-22-wave2-runtime-tui-mcp-optimization-spec.md`

## Steps

1. Run `bench-wave2.mjs` against current `dist/` to capture exact BEFORE metrics.
2. Implement **P5** in `src/tui/fullscreen.ts` (scrollbar-first width, prefix/tail split, incremental streaming Markdown block cache, 16ms leading+trailing coalescing, bounded `bodyCacheByWidth`).
3. Implement **P6** in `src/mcp/registry.ts` & `src/mcp/tool-catalog.ts` (concurrent connect/disconnect, `ensureCatalogFresh()`, precomputed BM25 TF & `byFullName` map).
4. Implement **P8** in `src/dashboard-server.ts` (parallel `readdir`/bounded `stat`, top-20-before-read with 2,400-byte slice, `snapshotInFlight` coalescing, `Promise.all` fetches, single `JSON.stringify`).
5. Implement **NEW-2** in `src/daemon.ts` (hoisted/cached `buildToolRegistry`, 2s-TTL config cache, bounded 64-entry LRU caches for `SessionScheduler` & `SessionGoalManager`).
6. Add permanent invariant tests in `tests/unit/perf-invariants-wave2.test.mjs`.
7. Rebuild (`npm run desktop:build`), verify `dep-layers.mjs --strict --strict-cycles`, run invariant + targeted + desktop + full unit tests, run `bench-wave2.mjs` AFTER benchmark, commit & push Wave 2.
