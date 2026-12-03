# OSWorld & WAA Qling Harness Optimization Plan

1. **Step 1 — Docs**: Write spec & plan under `docs/superpowers/`.
2. **Step 2 — Adapters**: Update `benchmarks/osworld/qling_osworld_agent.py` (WSL2 `node.exe` + `dist/index.js`, `WSLENV`, `--workspace`, foreground-first `compact_a11y_tree()`, `save_annotated_screenshot()`, remote-VM prompt, `TimeoutExpired` handling, 6-step session rotation) and `benchmarks/waa/mm_agents/qling/agent.py` (matching `WSLENV`, `node.exe`, `--workspace`, `to_host_path`, `TimeoutExpired`).
3. **Step 3 — Tests + 1-Step Live Smoke**: Extend `tests/unit/benchmark-resilience-optimization.test.mjs`, run unit tests, and run a 1-step live WSL2→Windows smoke test confirming `vision_analyze` is NOT denied and real `pyautogui.*` actions are returned.
4. **Step 4 — Re-Run OSWorld (10 Tasks)**: Run `run_osworld_10.py` (`--max-steps 15`) with `grok-4.7` and read `summary.json`.
5. **Step 5 — Gate & Push**: Run `npm run build`, `dep-layers.mjs --strict`, unit tests, `git diff --check`, commit, push, and watch GitHub Actions CI.
