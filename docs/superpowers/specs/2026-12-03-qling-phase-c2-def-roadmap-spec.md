# Phase C.2–F: Windows Unified Release, Public Benchmarks, Killer Workflows, AAIF/.mcpb & Open Core Control Plane — Spec

**Date**: 2026-12-03  
**Base Commit**: `57c029b` (branch `main`)

## 1. Scope & Architecture

### 1.1 Phase C.2 — Windows Desktop + CLI Unified Installer (`v2.0.0`)
- `desktop/build/installer.nsh`: NSIS `customInstall` / `customUnInstall` macros registering `$INSTDIR\resources\cli` into user-level `HKCU\Environment` `PATH` and broadcasting `WM_SETTINGCHANGE` without requiring Administrator elevation.
- `desktop/electron-builder.json`: Packages `Qling Desktop` (`perMachine: false`, `nsis` + `portable`), bundles CLI via `extraResources`, and supports optional Microsoft Artifact Signing (`azure` sign provider).
- `.github/workflows/release-v2-desktop-cli.yml`: Tag/`workflow_dispatch` release workflow building portable CLI + Desktop installer, running optional Azure Artifact Signing when secrets are present, and publishing WinGet (`Scope: user` / `/currentuser`) + Scoop updates.

### 1.2 Phase D — Public Benchmark Harnesses (SWE-bench / WAA / OSWorld 2.1)
- `src/eval/swebench-runner.ts` (`adapters` rank 4): Runs `qling run --json` (or injectable executor) per instance, extracts `git diff`, formats `predictions.jsonl`, and captures latency, `cacheHitRate`, and `TaskCostLedger` USD/CNY cost.
- `src/eval/benchmark-scoreboard.ts` (`adapters` rank 4): Aggregates `resolveRate`, `cacheHitRate` (target `>= 0.75`), median duration, and average USD/CNY cost across SWE-bench, WAA (154 tasks), and OSWorld 2.0/2.1 (361 tasks).
- `benchmarks/swebench/run_qling_swebench.mjs`: CLI manifest runner outputting `predictions.jsonl` + `scoreboard.json`/`.md`.
- `benchmarks/waa/mm_agents/qling/agent.py` & `benchmarks/osworld/qling_osworld_agent.py`: Python wrappers (`reset()`, `predict(instruction, obs)`) bridging Qling Computer Use v3 + HCU AX projection.

### 1.3 Phase E — Three Killer Production Workflows
- **E1 (`src/computer-use/audit-bundle.ts`, `agent-runtime` rank 3)**: `validateOoxmlIntegrity()` (ZIP header + required OOXML XML entries for `.docx`/`.xlsx`/`.pptx`), `createAuditEvidenceBundle()` (SHA-256 hashes of screenshots/deliverables + isolation session metadata + manifest digest), `verifyAuditEvidenceBundle()` (tamper detection), wired into `src/computer-use/controller.ts`.
- **E2 (`src/session/session-importer.ts`, `domain` rank 2 + `src/commands/import.ts`, `cli` rank 6)**: `parseClaudeCodeTranscript()`, `parseCodexSession()`, `importExternalSession()`, `/import` slash & CLI command (`qling import --from claude-code|codex <file>`), registered in `COMMANDS`, `HELP_LINES`, `startup-contract.ts`, and `src/index.ts`.
- **E3 (`src/channels/interactive-card.ts`, `domain` rank 2 + `src/daemon.ts`)**: `CardCallbackStore` (HMAC-SHA256 single-use anti-replay), `buildSignedApprovalCard()` (Feishu/WeCom/DingTalk/Discord), `POST /channels/card-callback` in `daemon.ts` executing `approve`, `deny`, and `kill_switch` with `DurableEventLog` recording.

### 1.4 Phase F — AAIF Skills, `.mcpb` ESRP Signing & `ee/` Open Core Control Plane
- **F1 (`src/skills/aaif-validator.ts` & `src/skills/mcpb-bundle.ts`, `domain` rank 2 + `src/commands/skill.ts`)**:
  - AAIF 6-field Frontmatter validator (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`) + progressive-disclosure token estimate.
  - Microsoft MCP ESRP-compatible `.mcpb` ZIP EOCD builder/verifier reserving `16,384`-byte zero-padded EOCD comment zone (`ESRP_EOCD_COMMENT_BYTES = 16384`) for detached PKCS#7/HMAC/Ed25519 signature envelopes, avoiding MCPB Issue #282 `"Invalid comment length"`.
  - Wired into `/skill validate|pack-mcpb|verify-mcpb`.
- **F2 (`ee/` independent directory)**:
  - MIT Core + BYOAPI zero-markup remains in root; `ee/` hosts Enterprise Control Plane MVP (`rbac-sso.ts`, `supply-chain-policy.ts`, `audit-archive.ts`, `team-budget-proxy.ts`, `cloud-scheduler.ts`, `server.ts`) using Node 22 built-ins.

## 2. Verification Criteria
- `npm run build` + `npx tsc -p ee/tsconfig.json` pass.
- `tests/unit/phase-c2-packaging-release.test.mjs`, `phase-d-benchmarks.test.mjs`, `phase-e-killer-workflows.test.mjs`, `phase-f-aaif-mcpb-ee.test.mjs` all pass (including Python 3.12 wrapper execution and live `ee/` HTTP server tests).
- `npm run entry:check`, `node scripts/dep-layers.mjs --strict` (`0` forbidden reverse edges), `npm run ci:check`, Desktop (`typecheck`, `test`, `build`), and GitHub Actions CI all pass.
