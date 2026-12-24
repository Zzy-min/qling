# Wave 10.1 — Credibility & Truthfulness Fixes (Spec)

**Date**: 2026-12-23  
**Baseline**: `main · cf7b9ad`  
**Target Source Version**: `2.0.0` (unpublished on external channels; latest verified published installer remains `1.5.0`)

## Scope
Strictly three P0 credibility fixes with zero unrelated UI refactors, no new providers, no removed public APIs, and no remote push or release publishing:

1. **Version Consistency (W10-01)**:
   - Root `package.json` is the single source of truth for source version (`2.0.0`).
   - `README.md` and `README.en.md` clearly distinguish `main` source version (`2.0.0`, unpublished) from the latest verified published installer version (`1.5.0`).
   - `scripts/validate-packaging.mjs` verifies `desktop/package.json`, `README.md`, and `README.en.md` consistency when those files exist, and rejects claims that an unpublished `sourceVersion` is already published across all channels.

2. **Cross-Agent Session Import Semantics (W10-02 / W10-03)**:
   - `src/session/session-importer.ts` introduces `SessionImportReport`, `parseClaudeCodeTranscriptDetailed`, and `parseCodexSessionDetailed`.
   - `tool_result` blocks inside Claude Code/Codex `user` envelopes are ALWAYS emitted as `role: "tool"` messages (never coerced into `role: "user"`).
   - `tool_use` / `function_call` blocks become `assistant.tool_calls`; `function_call_output` becomes `role: "tool"`.
   - Corrupted JSON lines, non-object records, unsupported/metadata types, and approval/permission records are counted and surfaced in `report.warnings` (capped). External approvals are never inherited (`inheritedApprovals: false`).
   - `recoveryLevel` is explicitly `"conversation"` (`activeRun: null`, `recoveryState: null`).
   - Existing exports `parseClaudeCodeTranscript` and `parseCodexSession` keep returning `Message[]` for full backward compatibility.

3. **Benchmark Statistics & Fixture vs Official Distinction (W10-04 / W10-05 / W10-06)**:
   - `src/eval/benchmark-scoreboard.ts` separates `pendingTasks`, `verifiedTasks`, `verificationCoverage`, `verifiedResolveRate` (`number | null`), and `confirmedResolveRate` (preserving `resolveRate` = `confirmedResolveRate` for backward compatibility).
   - Missing telemetry (`null`, `undefined`, `NaN`, negative) is excluded from cache/cost denominators (`knownCacheHitTasks`, `knownCostTasks`); genuine `0` is preserved and included.
   - `src/eval/swebench-runner.ts` emits `null` for missing `cacheHitRate` / `costUsd` / `costCny` while preserving genuine `0`.
   - `src/eval/public-benchmarks.ts` marks adapter runs with `evaluationKind: "fixture_adapter"`, `isOfficialBenchmarkResult: false`, and an explicit disclaimer.
