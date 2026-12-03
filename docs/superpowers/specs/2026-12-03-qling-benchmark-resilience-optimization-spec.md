# Qling Benchmark Resilience & Optimization Spec

**Date**: 2026-12-03  
**Base Commit**: `e54d571`  
**Context**: Empirical findings from local official Docker/KVM benchmark runs:
- **SWE-bench Verified (10 tasks)**: 4/10 (40.0%) resolved, 0 empty patches, 8/10 hit 480s timeout (`ok=false`, `costUsd=0`, `cacheHitRate=0`).
- **SWE-bench Multilingual (10 tasks)**: 2/10 (20.0%) resolved, 2/4 non-empty resolved, 3 tasks timed out at 360s with 0-byte patch, 3 tasks exited in ~11s with 0-byte patch.
- **OSWorld (10 tasks)**: 0/10 resolved (9 ran 12 steps cleanly, 1 Playwright setup error).

## Root Causes & Fixes

1. **Missing Wall-Clock Time-Budget Wrap-Up** (`src/agent/time-budget.ts`, `src/agent/main-loop.ts`)
   - Headless runs killed at OS timeout (`SIGTERM`) lose clean wrap-up and final `result` JSON.
   - Fix: Read `QLING_RUN_DEADLINE_MS` / `QLING_RUN_TIME_BUDGET_MS`. At 72% elapsed (`wrap_up`), inject `<time_budget_wrap_up>` synthetic message prompting Qling to stop exploring, write minimal fix if none exists, or run focused verification and finish. At 92% elapsed (`exhausted`), checkpoint and pause gracefully before external timeout.

2. **Missing Cost & Cache Hit Rate in Headless Telemetry** (`src/usage-ledger.ts`, `src/agent/loop-telemetry.ts`, `src/cli/headless-json.ts`, `src/agent-loop.ts`)
   - `UsageLedger` dropped `cacheReadTokens`/`cacheCreationTokens`, and `formatHeadlessResult` omitted `cacheHitRate`, while missing provider price left `costUsd` omitted.
   - Fix: Track `cacheReadTokens` / `cacheCreationTokens` and `cacheHitRate` through `UsageLedger` -> `getSessionStats()` -> `formatHeadlessResult().usage`, and compute fallback pricing via `TaskCostLedger` in `swebench-runner.ts` when `costUsd` is absent.

3. **SWE-bench Runner Lacked Transient Retry & Container Test Hint** (`src/eval/swebench-runner.ts`, `benchmarks/swebench/run_qling_swebench.mjs`)
   - Fast ~11s API/rate-limit failures produced 0-byte patches without retry; host execution lacked `docker exec` hint when a container is available.
   - Fix: Inject `QLING_RUN_DEADLINE_MS`, add `docker_container`/`test_command` prompt hint, retry fast failures (`ok === false && patchBytes === 0 && durationMs < 60_000`) up to `--retries` (default 2), and support `--retry-empty` with `--resume`.

4. **OSWorld & WAA Lacked Screenshot Vision Grounding, Session Persistence & Loop Guard** (`benchmarks/osworld/qling_osworld_agent.py`, `benchmarks/waa/mm_agents/qling/agent.py`)
   - Text-only XML AXTree without screenshots and stateless 1-turn CLI invocations caused blind clicking and repeated actions.
   - Fix: Persist `obs["screenshot"]` to per-step PNG (with WSL->Windows path mapping when invoking Windows `node.exe`), instruct Qling to inspect with `vision_analyze`, reuse `session.id` via `--resume`, detect repeated action loops, and parse `usage.costUsd` / `usage.cacheHitRate` + clamp coordinates.

5. **Repository Hygiene** (`.gitignore`)
   - Ignore `__pycache__/` and `*.pyc`, and untrack previously committed `.pyc` artifacts.
