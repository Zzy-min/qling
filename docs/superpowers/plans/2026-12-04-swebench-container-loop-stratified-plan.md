# Container-Backed SWE-bench Test Loop & Stratified 100-Task Plan

Date: 2026-12-04
Spec: [2026-12-04-swebench-container-loop-stratified-spec.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-12-04-swebench-container-loop-stratified-spec.md)

## Checklist
1. [ ] Create `src/eval/swebench-container.ts` and `benchmarks/swebench/container_test_exec.mjs`.
2. [ ] Wire `containerMode` and auth-expiry fail-fast into `src/eval/swebench-runner.ts` and `benchmarks/swebench/run_qling_swebench.mjs`.
3. [ ] Create `benchmarks/swebench/prepare_stratified_swebench.py` (50 Verified + 50 Multilingual, `seed=42`).
4. [ ] Add `tests/unit/swebench-container-loop.test.mjs`, build, run unit suites, verify `dep-layers.mjs --strict`, and check line counts.
5. [ ] Commit & push Phase 2 harness to `origin/main`.
6. [ ] Generate `verified-50-stratified.json` & `multilingual-50-stratified.json` (`--skip-clone`) and run 1-container `pytest` live smoke test on `astropy__astropy-12907`.
