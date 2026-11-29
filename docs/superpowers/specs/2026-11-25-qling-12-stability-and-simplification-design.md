# QLING 12.0 — Agent Stability, Environment Reconciliation & UI Simplification Design Spec

- **Date**: 2026-11-25
- **Repository**: `D:\Projects\Active\AI\qling` (branch `codex/first-run-auth`, baseline `HEAD ed75f6519f66d98ba6a5c28b25a00782282f80d3`)
- **Scope**: Environment reconciliation, complex-task failure root-cause repair, historical state audit & non-destructive conversation cleanup Dry Run, minimalist Desktop UI simplification (zero lost capabilities), and multi-level verification.

---

## 1. Environment Audit & Configuration Priority Contract

### 1.1 Audited Windows 11 Host Baseline
| Dimension | Real Measured Value | Health Status |
|---|---|---|
| OS / Architecture | Windows 11 (`10.0.26100.0`, `X64`) | PASS |
| Shell / Encoding | PowerShell `5.1`, Windows ACP `CP936` (`GBK`) | WARN (causes `cmd.exe` stderr mojibake in `bash.ts`) |
| Node / npm | Node `v22.23.3`, npm `10.9.4` | PASS |
| Python / Git | Python `3.12.10`, Git `2.53.0.windows.2` | PASS |
| Electron / Desktop | Electron `40.9.3`, Vite + React 19 | PASS |
| Local `cua-driver` | `C:\Users\Lenovo\AppData\Local\Programs\Cua\cua-driver\bin\cua-driver.exe` | WARN (installed on `PATH`, but unset in `~/.qling/.env`) |
| Proxy Env | `HTTP_PROXY=http://127.0.0.1:7897`, `NODE_USE_ENV_PROXY=0`, `NO_PROXY=localhost,127.0.0.1,::1,api.deepseek.com,...` | WARN (mixed proxy env requires explicit doctor visibility) |
| Provider / Model Env | Process env `QLING_LLM_PROVIDER=mistral` + `QLING_LLM_MODEL=deepseek-v4-1-flash-1017` | WARN (cross-provider model name mismatch risk) |

### 1.2 Canonical Configuration Priority Order
All entrypoints (`qling` CLI, `qlingd` daemon, `qling-desktop` Electron Host) follow a transparent priority order:
1. **Runtime / CLI / Session Override** (`applyLlmSession`, CLI flags, IPC session patch) — highest priority
2. **Process Environment Variables** (`process.env.*` inherited at launch)
3. **Trusted Workspace `.env` / `.qling/config.yaml`** (blocked for untrusted workspaces via `BLOCKED_UNTRUSTED_DOTENV_EXACT` / `PREFIXES`)
4. **User Global `~/.qling/.env` & `~/.qling/config.yaml`**
5. **Code Defaults** (`DEFAULT_CONFIG` in `src/config.ts`) — lowest priority

```mermaid
flowchart LR
  D["5. Code Defaults (src/config.ts)"] --> G["4. User Global (~/.qling/.env & config.yaml)"]
  G --> W["3. Trusted Workspace (.env & .qling/config.yaml)"]
  W --> E["2. Process Environment (process.env)"]
  E --> R["1. Runtime / Session / CLI Override"]
  R --> A["Resolved AgentLoop & Tool Dispatcher"]
```

---

## 2. Complete Agent Execution Chain & Error Propagation

```mermaid
flowchart TD
  U["1. User Input (CLI / Desktop IPC chat.send / Mission)"] --> S["2. DesktopSessionSupervisor / AgentLoop.addUserMessage"]
  S --> P["3. Execution Mode & Task Complexity Classifier (direct | planned | delegated)"]
  P --> C["4. ContextBuilder & WorkingMemory / Compaction"]
  C --> M["5. LlmClient Chat Completion (stream / retry / abort signal)"]
  M --> T["6. ToolCall Parser & Schema Validator"]
  T --> G["7. Guard Hooks + SandboxProfile + ApprovalGate (DesktopChannel)"]
  G --> X["8. Tool Dispatcher (bash / read / write / patch / search / computer_use / mcp / subtask)"]
  X --> O["9. Observation Truncation, Encoding Decode & Fold"]
  O --> F["10. RunEfficiencyGuard (PROGRESS_PHASE / NO_PROGRESS_HALT / Fingerprint Loop)"]
  F --> V["11. StagedVerifier & Evidence Grounding Gate (no fake completion)"]
  V --> K["12. Atomic Session Save + RunCheckpoint + JSONL RunTrace"]
  K --> UI["13. Sequenced DesktopEventSync Push -> React Workbench & Inspector"]
  X -.->|"Tool Error / Timeout / Mojibake"| R["14. Failure Taxonomy & Recovery Policy (retry / narrow_recovery / pause)"]
  M -.->|"429 / 5xx / Network / Abort"| R
  G -.->|"Denied / Approval Timeout"| R
  R -.-> C
```

---

## 3. Real Historical Trace Root-Cause Diagnosis (`361` Run Traces, `258` Sessions)

Statistical audit of `~/.qling/runs` (`361` JSONL traces) and `~/.qling/sessions` (`258` sessions):
- **Non-terminal/failed outcomes (`122` traces)**: `attempt_completed:recovering` (`39`), `run_completed:interrupted` (`27`), `result_evaluated:recovering` (`12`), `run_completed:failed` (`8`), `run_completed:canceled` (`6`), `model_retry_exhausted:failed` (`3`), `run_completed:exhausted` (`1`).
- **Efficiency guard triggers**: `verify_or_finish` (`711`), `replan_repository` (`135`), `narrow_recovery` (`29`), `correct_parameters` (`11`), `checkpoint` (`4`).
- **Tool failures**: `bash` (`324`), `patch` (`40`), `read` (`6`), `deepseek_fetch` (`5`), `bg_wait` (`4`), `subtask` (`3`), `write` (`2`), `vision_analyze` (`2`), `search` (`2`).

### Ranked Root Causes (Confirmed in Real Traces)
| ID | Severity | Category | Root Cause & Exact File/Line | Real Trace Evidence |
|---|---|---|---|---|
| **RC-01** | **P0** | Tool Execution / Windows Encoding | `src/tools/bash.ts:31,342` spawns `cmd.exe /c` on Windows and decodes chunks via UTF-8 `Buffer.toString()`, turning Chinese `CP936`/`GBK` stderr (`系统找不到指定的路径`) into `U+FFFD` mojibake and omitting `PYTHONUTF8=1`, causing blind retry loops (`324` `bash` failures). | `session-1795617879062` (`run_mww96roz_un63c`), `session-1794039349766` |
| **RC-02** | **P0** | Planner / Loop Interruption | `src/agent/main-loop.ts:1212,1232` injects `<efficiency_recovery>...只修正当前失败或完成必要交付检查` after **every** file `write`/`patch` (`PROGRESS_PHASE`), prematurely telling the model to stop multi-file tasks after writing the first file (`711` triggers) and mislabeling `PROGRESS_PHASE` as `category: "repeated_action"`. | `session-1795617879062` (`[56]-[57]`) |
| **RC-03** | **P1** | Tool Availability / Computer Use | `src/tools/index.ts:245` & `src/desktop/session-supervisor.ts:519`: when `cua-driver.exe` is installed on `PATH`, Desktop `AgentLoop` still omitted `computer_use` unless `QLING_FEATURES_COMPUTER_USE=true` was manually set in `.env`, and `createToolDispatcher` passed empty `driverPath=""`. | `session-1795617879062` ("使用computer use在画板上画一个爱心") |
| **RC-04** | **P1** | Desktop Lifecycle / Interruption | `desktop/electron/main.cjs:48,851`: `--smoke` defaulted `INITIAL_STATE_DIR` to `~/.qling` when `--state-dir` was omitted, and clicking window close (`×`) immediately terminated `hostBridge` even when System Tray was active (`27` `interrupted` runs). | `~/.qling/runs` `run_completed:interrupted` (`27`) |
| **RC-05** | **P1** | File Editing / Windows Mixed EOL | `src/tools/patch.ts:106-112`: `detectConsistentLineEnding` returns `null` on files with mixed `\r\n` + `\n` line endings on Windows, disabling LF normalization and causing `PATCH_SEARCH_NOT_FOUND` (`40` `patch` failures). | `~/.qling/runs` `patch` failures (`40`) |
| **RC-06** | **P2** | Environment Reconciliation & Doctor | `src/doctor.ts:288-297` mutated `checks` after `summarize(checks)` using global `process.env` instead of `options.env`, and lacked checks for provider/model mismatch, proxy env conflict (`HTTP_PROXY` + `NODE_USE_ENV_PROXY=0`), and `cua-driver.exe` discovery. | `qling doctor` audit |
| **RC-07** | **P1** | Build Reliability | `scripts/clean-dist.mjs` deleted `dist/` without deleting `tsconfig.tsbuildinfo`, causing `tsc` incremental builds to silently skip emitting `dist/*.js`! | Reproduced during `npm run build` |

---

## 4. Historical Data Architecture & Safe Conversation Cleanup Plan

```mermaid
erDiagram
  SESSIONS ||--o{ RUN_TRACES : "emits JSONL in runs/"
  SESSIONS ||--o{ RUN_CHECKPOINTS : "saves checkpoints in run-checkpoints/"
  SESSIONS ||--o{ SESSION_TASKS : "tracks sub-tasks in session-tasks/"
  SESSIONS ||--o{ SESSION_GOALS : "stores goals in session-goals/"
  MISSIONS }o--|| SESSIONS : "references sessionId (KEEP MISSIONS)"
  MEMORY_DB ||--o{ MEMORY_ENTRIES : "SQLite WAL long-term facts (KEEP MEMORY)"
  CONFIG_AUTH ||--|| DOTENV : ".env + auth/ + mcp-servers.json (KEEP CONFIG)"
```

### Cleanup Boundary Contract (`scripts/clean-conversation-history.mjs`)
- **Default Mode**: `--dry-run` ONLY (100% read-only; zero deletions without explicit `--execute --confirm-delete-conversations` after user confirmation).
- **Scoped for Conversation History Cleanup**:
  - `sessions/*.json` & `sessions/*.json.bak`
  - `runs/**` (ephemeral per-run trace JSONLs)
  - `run-checkpoints/**` (ephemeral per-run checkpoints)
  - `session-tasks/**` & `session-goals/**`
  - `tmp/**` & `diagnostics/**`
- **Strictly Protected (NEVER Deleted)**:
  - `.env`, `config.yaml`, `auth/`, `mcp-servers.json`, `skills/`, `trusted-workspaces*`
  - `missions/**` (preserved intact; dry-run reports any `mission.sessionId` references)
  - `memory/**` (SQLite WAL long-term memory preserved intact; dry-run reports row counts)
  - All user workspace files and deliverables

---

## 5. Minimalist Desktop UI Simplification & 100% Feature Mapping

### Design Principles
1. **Default Calm Two-Pane Focus**: Left Navigation + Center Conversation Workbench by default (`inspectorOpen` defaults to `false` on fresh launch, auto-badged in TitleBar and one-click / `Ctrl+I` expandable on demand).
2. **Progressive Disclosure in Navigation**: Primary Sidebar shows the 4 daily-use workspaces (`对话`, `任务`, `文件`, `设置`); low-frequency specialist tools (`桌面控制`, `授权与审计`) tuck neatly under a collapsible `更多工具` section (auto-expanded whenever `activeView` is inside it, `pendingApprovalCount > 0`, or `computerUseStreaming` is live).
3. **Reduced Chrome & Control Clutter**: Streamline Inspector timeline header (clean segmented view + single contextual action), quiet single-line StatusBar, and calmer message/composer borders while keeping **every single capability, shortcut, test ID, and RPC intact**.

### Complete UI Feature Mapping Table (Zero Capability Loss Proof)
| Existing Feature / Page | Before Location | After Simplification Location | Retained 100%? |
|---|---|---|---|
| 新建对话 (`Ctrl+N`) | Left Sidebar top button | Left Sidebar top button + `Ctrl+K` | YES |
| 对话工作台 + 流式输出 + 附件拖拽 | Left Sidebar `对话工作台` + Center | Left Sidebar `对话` + Center | YES |
| 工具调用折叠组 (`>=4` 步自动折叠，失败常驻) | `ChatWorkbench` `ToolCallStack` | `ChatWorkbench` `ToolCallStack` | YES |
| 内联高危工具授权卡片 + 影响说明 | `ChatWorkbench` `ApprovalCard` | `ChatWorkbench` `ApprovalCard` | YES |
| Mission 长程任务中心 (创建/暂停/恢复/取消/报告) | Left Sidebar `Mission 任务` | Left Sidebar `任务` | YES |
| 文件与成果浏览 + Git Diff 视图 | Left Sidebar `文件与成果` | Left Sidebar `文件` | YES |
| 设置与系统 (模型/MCP/Skills/Memory/Doctor/外观) | Left Sidebar `设置与系统` | Left Sidebar `设置` | YES |
| Computer Use 桌面观察与人工接管工作区 | Left Sidebar `桌面控制` | Left Sidebar `更多工具 -> 桌面控制` (LIVE 时自动展开) + `Ctrl+K` | YES |
| 授权与审计策略中心 | Left Sidebar `授权与审计` | Left Sidebar `更多工具 -> 授权与审计` (待审批 `>0` 时自动展开) + `Ctrl+K` | YES |
| 会话搜索 / 分支 (`Fork`) / 删除 / 回退 (`Rewind`) / 压缩 (`/compact`) | Sidebar search & row hover + Chat actions | Sidebar search & row hover + Chat/Composer actions | YES |
| 执行检查器 (时间线 L1/L2/L3、只读回放、脱敏诊断导出、授权、变更、上下文) | Right `InspectorPane` (default open) | Right `InspectorPane` (default collapsed, `Ctrl+I` / TitleBar button + badge) | YES |
| 命令面板 (`Ctrl+K`) / 主题切换 / 密度切换 / 新建窗口 | TitleBar + StatusBar + `Ctrl+K` | TitleBar + quiet StatusBar + `Ctrl+K` | YES |
