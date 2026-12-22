# Wave 1 Spec: Core Runtime Hot-Path Acceleration (P1, P2, P3, P4, P7)

Date: 2026-12-22
Baseline HEAD: `edad28e`

## Goal

Achieve measurable multi-fold to order-of-magnitude speedups and IPC byte reductions across five verified runtime hot paths **without removing any feature**:

- **P1 — Computer-Use PNG & IPC Dedup**: Eliminate redundant SHA-256 hashing, base64 re-encoding, eager base64 decoding on unchanged frames, and duplicated `dataUrl` payloads in push events.
- **P2 — Per-Turn System Prompt & Plan Rebuild Caching**: Eliminate O(M²) repo-map string joining, unindexed KG symbol queries, repeated rule-file/trust-store disk reads, unchanged-query memory retrieval (and remote embeddings), dynamic imports in hot loops, and per-turn SQLite plan reopening.
- **P3 — Subagent / Swarm Cold-Start Trim**: Skip heavy process-level subsystems (`SessionActor`, `MissionManager`, `DiscoveryRegistry`, `WAL`, `CognitiveIndex`, `ProjectionWorker`, `MemoryCardIndex` bulk re-upsert, `MetricsCollector`, `DashboardServer`, `OtelTraceBridge`, `RunTraceStore` disk writes, `publishProcessLlmSession`, `sessionEnd`/`linkSessionGraph`) for subagents while **strictly preserving** `PreToolUse` JSON hooks and audit logging.
- **P4 — `MemoryCardIndex` Acceleration**: Explicit column projections (no `vector` BLOBs when unneeded), cached prepared statements, transactional `upsertMany`, zero-copy `Float32Array` with precomputed norms, SQL sensitivity pushdown with safe `supersedes` check, incremental O(K·N) MMR with precomputed tokens, and single-transaction `last_accessed_at` touch.
- **P7 — WAL Double-fsync Elimination & Replay Optimization**: Fix latent crash-recovery bug in `WriteAheadLog.loadState()` (always scan `wal.jsonl` even when `wal-state.json` is missing), serialize ops via promise chain, remove per-append `saveState()` (persist on `checkpoint()` and dirty `close()`), batch WAL replay via `applyWALEntries()` in O(N log N), binary-search insert in `PersistedMemory.add()`, hoist query tokenization/CJK grams out of `getRelevant()`/`getRelevantSync()` loops, and O(K·N) `mmrRerank()`.

## Non-Negotiable Invariants

1. Zero feature deletion across CLI, Desktop Studio, TUI, MCP, Channels, Computer Use, Skills, and Missions.
2. `getStatus()` RPC keeps returning full `latestFrame.dataUrl` by default; push events omit duplicated `dataUrl` in `state.latestFrame` and Desktop merges safely via `mergeComputerUseState`.
3. Subagents MUST still install and enforce `installJsonHooks({ ..., emitSessionStart: false })` so `PreToolUse` deny rules and audit events remain active.
4. `MemoryCardIndex.search()` preserves semantic-only hits (`keyword === 0 && semantic >= 0.2`), CJK bigram matching, sensitivity exclusion, `supersedes` handling, and MMR tie-breaking semantics.
5. `WriteAheadLog.init()` recovers `lastSeq` from `wal.jsonl` even if `wal-state.json` is deleted or corrupted.
6. `node scripts/dep-layers.mjs --strict --strict-cycles` remains at 0 forbidden edges and 0 SCC cycles.
