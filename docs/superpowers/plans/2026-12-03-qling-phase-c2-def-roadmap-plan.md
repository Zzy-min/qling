# Phase C.2–F Roadmap Implementation Plan

**Date**: 2026-12-03  
**Spec**: [2026-12-03-qling-phase-c2-def-roadmap-spec.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-12-03-qling-phase-c2-def-roadmap-spec.md)

## Execution Steps
1. **Step 1**: Write Spec & Plan under `docs/superpowers/`.
2. **Step 2 (Phase C.2)**: Create `desktop/build/installer.nsh`, `desktop/electron-builder.json`, `.github/workflows/release-v2-desktop-cli.yml`.
3. **Step 3 (Phase D)**: Create `src/eval/swebench-runner.ts`, `src/eval/benchmark-scoreboard.ts`, `benchmarks/swebench/run_qling_swebench.mjs`, `benchmarks/waa/mm_agents/qling/agent.py`, `benchmarks/osworld/qling_osworld_agent.py`.
4. **Step 4 (Phase E)**:
   - E1: `src/computer-use/audit-bundle.ts` + wire into `src/computer-use/controller.ts`.
   - E2: `src/session/session-importer.ts` + `src/commands/import.ts` + wire into `commands/index.ts`, `commands/help.ts`, `cli/startup-contract.ts`, `src/index.ts`.
   - E3: `src/channels/interactive-card.ts` + wire `POST /channels/card-callback` into `src/daemon.ts`.
5. **Step 5 (Phase F)**:
   - F1: `src/skills/aaif-validator.ts`, `src/skills/mcpb-bundle.ts` + wire `validate|pack-mcpb|verify-mcpb` into `src/commands/skill.ts`.
   - F2: `ee/package.json`, `ee/tsconfig.json`, `ee/README.md`, `ee/src/{auth/rbac-sso,policy/supply-chain-policy,audit/audit-archive,budget/team-budget-proxy,heartbeat/cloud-scheduler,server}.ts`.
6. **Step 6**: Create `phase-c2-packaging-release.test.mjs`, `phase-d-benchmarks.test.mjs`, `phase-e-killer-workflows.test.mjs`, `phase-f-aaif-mcpb-ee.test.mjs`.
7. **Step 7**: Update `CHANGELOG.md` + `.gitignore` (`ee/dist/`) and run full verification gate (`npm run build`, `tsc -p ee/tsconfig.json`, `entry:check`, `dep-layers.mjs --strict`, `ci:check`, Desktop suite, `git diff --check`).
8. **Step 8**: Commit, push to `origin/main`, and verify GitHub Actions CI passes green.
