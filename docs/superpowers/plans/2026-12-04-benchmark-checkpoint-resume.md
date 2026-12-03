# Benchmark Checkpoint & Resume Workflow (2026-12-04)

## Landed Commits (`origin/main`)
1. `84b4aa9` — **Phase 1 (Native Multimodal GUI & Persistent `gui-worker`)**:
   - `Message.images` across OpenAI / Anthropic / Responses (`src/providers/multimodal.ts`), `qling gui-worker` (`src/cli/gui-worker.ts`), `--image` on `qling run`, native `computer_use` capture attachment, and upgraded `benchmarks/osworld/qling_osworld_agent.py`.
   - Verified `E:\qling-benchmarks\runs\grok47-osworld-10-v3\summary.json`: **6/10 (60.0%)** passed (up from 1/10 / 10.0% baseline). The 4 missed tasks were 2x 90s step timeouts (`os/bedcedc4`, `libreoffice_writer/0a0faba3` — timeout now raised to 150s + 1x retry in `qling_osworld_agent.py`) and 2x `grok_cli_session` expiry at 23:47:33+08:00 (`chrome/bb5e4c0d`, `chrome/06fe7178`; `libatomic1` fix verified, setup succeeded cleanly).
2. `3730b2c` — **Phase 2 (Containerized SWE-bench Test Loop & Stratified 50+50 Sampler)**:
   - `src/eval/swebench-container.ts`, `benchmarks/swebench/container_test_exec.mjs`, `--container-mode` + `--prune-images-every` + auth-expiry fail-fast in `src/eval/swebench-runner.ts` & `benchmarks/swebench/run_qling_swebench.mjs`, and `benchmarks/swebench/prepare_stratified_swebench.py`.
   - Generated stratified manifests (`seed=42`, `--skip-clone`):
     - `E:\qling-benchmarks\tasks\verified-50-stratified.json` (50 tasks across all 12 Verified repos)
     - `E:\qling-benchmarks\tasks\multilingual-50-stratified.json` (50 tasks across 41 Multilingual repos)

## Resume Steps (Next Session)
1. **Re-authorize Grok** (expired 2026-12-03 23:47:33+08:00):
   ```powershell
   node D:\Projects\Active\AI\qling\dist\index.js login grok
   ```
2. **Optional — Re-run remaining 4 OSWorld tasks** (remove the 4 `score=0.0` lines from `E:\qling-benchmarks\runs\grok47-osworld-10-v3\results.jsonl` and resume):
   ```powershell
   wsl -d Ubuntu -- /mnt/e-ext4/venvs/osworld/bin/python -u /mnt/e/qling-benchmarks/scripts/run_osworld_10.py --out-dir /mnt/e/qling-benchmarks/runs/grok47-osworld-10-v3 --model-label grok-4.7 --max-steps 25 --resume
   ```
3. **Clone 50+50 stratified repos & run 1-container smoke test** (`astropy__astropy-12907`):
   ```powershell
   wsl -d Ubuntu -- env HTTP_PROXY=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897 /mnt/e-ext4/venvs/swebench/bin/python /mnt/d/Projects/Active/AI/qling/benchmarks/swebench/prepare_stratified_swebench.py --dataset princeton-nlp/SWE-bench_Verified --count 50 --seed 42 --stratify-by repo --suite-dir verified-50 --out-tasks /mnt/e/qling-benchmarks/tasks/verified-50-stratified.json
   wsl -d Ubuntu -- env HTTP_PROXY=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897 /mnt/e-ext4/venvs/swebench/bin/python /mnt/d/Projects/Active/AI/qling/benchmarks/swebench/prepare_stratified_swebench.py --dataset SWE-bench/SWE-bench_Multilingual --count 50 --seed 42 --stratify-by language --suite-dir multilingual-50 --out-tasks /mnt/e/qling-benchmarks/tasks/multilingual-50-stratified.json
   ```
4. **Run Containerized SWE-bench 50+50 & Official Docker Evaluation**:
   ```powershell
   node D:\Projects\Active\AI\qling\benchmarks\swebench\run_qling_swebench.mjs --tasks E:\qling-benchmarks\tasks\verified-50-stratified.json --out E:\qling-benchmarks\runs\grok47-verified-50-container\predictions.jsonl --model grok-4.7 --model-label grok-4.7 --suite swe-bench-verified-50 --container-mode --prune-images-every 10 --resume --retry-empty
   node D:\Projects\Active\AI\qling\benchmarks\swebench\run_qling_swebench.mjs --tasks E:\qling-benchmarks\tasks\multilingual-50-stratified.json --out E:\qling-benchmarks\runs\grok47-multilingual-50-container\predictions.jsonl --model grok-4.7 --model-label grok-4.7 --suite swe-bench-multilingual-50 --container-mode --prune-images-every 10 --resume --retry-empty
   ```
