# Qling v2.0.0 (5c384cd) Audit Remediation & SCC Decoupling Plan

1. **Scoring, Turbo, Docker Cache & Full-Text Auth**:
   - `src/eval/benchmark-scoreboard.ts`, `benchmarks/swebench/run_qling_swebench.mjs`
   - `src/pipeline/hooks.ts`, `src/eval/swebench-runner.ts`
   - `src/guard/mxc-sandbox-adapter.ts`
2. **Plan-Mode & Worktree Isolation**:
   - `src/agent/tool-masking.ts`
   - `src/desktop/worktree-service.ts`
3. **Break All 4 Tarjan SCCs**:
   - `src/guard/sandbox-types.ts` (`guard/sandbox-driver.ts` <-> `guard/mxc-sandbox-adapter.ts`)
   - `src/providers/llm-types.ts` (`providers/llm-client.ts` <-> `providers/responses.ts` <-> `providers/anthropic-messages.ts`)
   - `src/desktop/host-env.ts` (`desktop/host.ts` <-> `desktop/session-supervisor.ts`)
   - `src/agent/subtask-types.ts`, `src/agent/subtask-agent-factory.ts`, `src/agent/main-loop-types.ts` (`agent-loop` 16-file SCC)
4. **Tests & Verification**:
   - Update `tests/unit/swebench-container-loop.test.mjs` and `tests/unit/property-fixed-bugs.test.mjs`.
   - Run `npm run build`, unit/PBT tests, `npm run desktop:test`, and `node scripts/dep-layers.mjs --strict --strict-cycles`.
