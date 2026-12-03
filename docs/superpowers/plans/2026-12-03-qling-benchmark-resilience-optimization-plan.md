# Qling Benchmark Resilience & Optimization Plan

1. **Step 1 — Docs**: Write spec & plan under `docs/superpowers/`.
2. **Step 2 — Time Budget**: Add `src/agent/time-budget.ts` and wire into `src/agent/main-loop.ts` (keep `< 800` lines).
3. **Step 3 — Telemetry**: Propagate `cacheReadTokens`, `cacheCreationTokens`, `cacheHitRate` through `src/usage-ledger.ts`, `src/agent/loop-telemetry.ts`, `src/agent-loop.ts`, and `src/cli/headless-json.ts`.
4. **Step 4 — SWE-bench Resilience**: Add `QLING_RUN_DEADLINE_MS` injection, `TaskCostLedger` fallback pricing, `docker_container` prompt hint, fast-failure retry, and `--retry-empty` to `src/eval/swebench-runner.ts` and `benchmarks/swebench/run_qling_swebench.mjs`.
5. **Step 5 — OSWorld & WAA**: Add screenshot PNG saving + `vision_analyze` grounding, `--resume` session persistence, action loop detection, and real telemetry/action parsing in `benchmarks/osworld/qling_osworld_agent.py` and `benchmarks/waa/mm_agents/qling/agent.py`.
6. **Step 6 — Hygiene**: Add `__pycache__/` & `*.pyc` to `.gitignore` and `git rm --cached` tracked `.pyc` files.
7. **Step 7 — Verification & Push**: Add `tests/unit/benchmark-resilience-optimization.test.mjs`, run `npm run ci:check`, Desktop (`typecheck`, `test`, `build`), `node scripts/dep-layers.mjs --strict`, `git diff --check`, commit, push to `origin/main`, and verify GitHub Actions CI passes green.
