# Wave 2 Spec: Runtime Servers, MCP & TUI Acceleration (P5, P6, P8, NEW-2)

Date: 2026-12-22
Baseline: Wave 1 commit

## Goal

Accelerate runtime I/O, streaming terminal rendering, MCP catalog lookups, Dashboard snapshot generation, and Daemon HTTP handlers without removing any feature:

- **P5 — Fullscreen TUI O(L²) Streaming Elimination (`src/tui/fullscreen.ts`)**:
  - Scrollbar-first width prediction (`narrowedWidth` first when scrollback exceeded viewport).
  - Prefix/tail split caching (`prefixRevision` vs `tailRevision`) with stack-safe array concatenation (no `push(...hugeArray)`).
  - Incremental block-level Markdown cache for `entry.streaming === true` (flushed to full parse on `completeAssistant`).
  - 16ms leading+trailing frame coalescing in `streamAssistant` (flushed synchronously on `completeAssistant`, `foldAssistantIntoThinking`, `append`, `appendTool`, `setOverlay`, `setTransientOutput`, `stop`, `flushWriteQueue`, `render(true)`).
  - Bound `bodyCacheByWidth` to max 2 widths.
- **P6 — MCP Registry & ToolCatalog (`src/mcp/registry.ts`, `src/mcp/tool-catalog.ts`)**:
  - Concurrent `connectAll()` (`Promise.all` preserving order) and `disconnectAll()` (`Promise.allSettled`).
  - `ensureCatalogFresh()` using `catalogDirty` + cheap O(servers) fingerprint (`name:connected:toolsLen`) instead of rebuilding BM25 on every read/tool call.
  - Precompute per-doc `tf: Map`, `termCount`, `lowerName`, `avgLength`, and `byFullName: Map` once in `replace()`.
- **P8 — Dashboard Server (`src/dashboard-server.ts`)**:
  - `listWorkspaceArtifacts()`: parallel `readdir` + bounded `stat` pool (concurrency 16) → sort + `.slice(0, 20)` first → read only first 2,400 bytes of the top 20 winners.
  - `getSnapshot()`: single-flight `snapshotInFlight` coalescing, `Promise.all` fetches, single `JSON.stringify(stable)` spliced with `generatedAt`/`revision`.
- **NEW-2 — Daemon (`src/daemon.ts`)**:
  - Hoist/cache `buildToolRegistry` and 2s-TTL `loadQlingConfig({})` cache for `executeMissionInBackground`.
  - Bounded 64-entry LRU caches for `SessionScheduler` and `SessionGoalManager` per `sessionId` across HTTP routes (keeping `loadGoal()` disk freshness for external writers).

## Invariants

1. Zero feature deletion; all TUI keybindings, MCP tool hydration/discovery, Dashboard JSON schemas/ETags, and Daemon REST contracts preserved.
2. `node scripts/dep-layers.mjs --strict --strict-cycles` remains at 0 forbidden edges and 0 SCC cycles.
3. Core monoliths (`src/agent-loop.ts`, etc.) remain strictly under 800 lines.
