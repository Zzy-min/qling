# Qling 10.0 — Full-System Audit, Testing, Remediation & Release Qualification Report

- **审计日期**：2026-11-25
- **审计基准**：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`，基线 `HEAD ed75f6519f66d98ba6a5c28b25a00782282f80d3` + 本地增量工作树）
- **安全备份**：非破坏性工作区快照已保存于独立审计目录（含 `HEAD.txt`、`git-status.txt`、`worktree.patch`），全程未触碰用户 `~/.qling` 真实数据库与个人会话。

---

## A. 项目真实状态

- **仓库位置**：`D:\Projects\Active\AI\qling`（`C:\Users\Lenovo\projects\qling` 为指向该路径的 Windows Junction）
- **Git 状态**：分支 `codex/first-run-auth`，基线 Commit `ed75f6519f66d98ba6a5c28b25a00782282f80d3`；无 `.gitmodules`；存在 2 个历史分离头 worktree。
- **真实技术栈**：
  - 核心 Runtime / CLI / Daemon / SDK：TypeScript + Node.js ESM (`>=22`，本机 `v22.23.3`) + `better-sqlite3`（WAL 模式）+ `@ast-grep/napi` + `@modelcontextprotocol/sdk` + `zod@3.25.76`
  - Web Dashboard：React + Vite (`src/dashboard-web/*` → `dist/dashboard-web/*`)
  - 原生桌面工作台（Qling Desktop）：Electron `40.9.3` (`desktop/electron/main.cjs`, `preload.cjs`) + React/TypeScript (`desktop/src/*`) + 私有 Stdio NDJSON JSON-RPC 2.0 宿主 (`src/desktop/host.ts`)
  - Computer Use：Qling `ComputerUseController` + `CuaMcpDriver` 对接本机 `cua-driver.exe 0.21.0`
  - Document Intelligence：TS 编排层 (`src/documents/*`) + Python `3.12.10` 结构感知引擎 (`scripts/doc_engine.py`：`pymupdf`、`python-docx`、`openpyxl`、`python-pptx`)
- **测试环境**：Windows 11 x64、Node `v22.23.3`、Python `3.12.10`、Electron `40.9.3`、`cua-driver 0.21.0`、.NET Framework `csc.exe`（便携启动器编译）。

---

## B. 全量模块与功能盘点（Feature Inventory）

| 模块 / 功能域 | 状态 | 真实代码位置与审计结论 |
|---|---|---|
| **Agent Loop & Decision Engine** | **Implemented** | `src/agent-loop.ts`, `src/agent/main-loop.ts`, `src/agent/decision-engine.ts`（7 维复杂度路由、过早停止拦截、空响应恢复、成本/轮次门禁） |
| **Tool Registry & Execution Engine** | **Implemented** | `src/tools/index.ts`, `src/agent/tool-orchestrator.ts`, `src/pipeline/consistency-checker.ts`（默认 JSON Schema 校验、超时与 `AbortSignal` 进程树终止、副作用包络） |
| **Task Contract & 4-Level TaskDAG** | **Implemented** | `src/plan/task-contract.ts`, `src/plan/task-dag.ts`, `src/plan/task-plan.ts`（Tier-0 不可变契约、5 层上下文装配、资源锁并行、保留已验证成果的重规划） |
| **Context Compaction & Memory (SQLite WAL)** | **Implemented** | `src/context-compactor.ts`, `src/memory.ts`, `src/memory/wal.ts`, `src/memory/memory-card-index.ts`, `src/runtime/event-journal.ts`（SQLite WAL + 校验和隔离 + 跨项目/敏感度零泄漏） |
| **Mission Runtime & Daemon (`qlingd`)** | **Implemented** | `src/mission/manager.ts`, `src/daemon.ts`（DAG `dependsOn`、优先级、`maxConcurrent`、`timeoutMs`、未知副作用恢复闸门，已实测真实 HTTP） |
| **Verification & Recovery Engine** | **Implemented** | `src/execution/verification-loop.ts`, `src/execution/recovery-controller.ts`（分级测试、非代码交付物确定性校验、非幂等未知副作用阻断盲目重试） |
| **Computer Use (Windows 11 + Cua 0.21.0)** | **Partially Implemented** | `src/computer-use/*`（后台截图、UIA 点击/输入、陈旧快照拦截、窗口移动漂移拦截已在实机合成窗口 6/6 验证；前台回退/系统权限弹窗故意不开放；高 DPI/多屏/第三方遮挡待扩测） |
| **Document Intelligence (PDF/DOCX/XLSX/PPTX/MD)** | **Partially Implemented** | `src/documents/*`, `scripts/doc_engine.py`（已实测 120–320 页 PDF、XLSX、PPTX、DOCX 手术式编辑与封面哈希保护；本机无 `soffice`/`tesseract`，故 DOCX 真实分页渲染与扫描 PDF OCR 诚实降级并显式标注） |
| **Browser Automation** | **Implemented** | `src/tools/browser-fetch.ts`, `src/tools/browser-act.ts`（前缀重定向隔离与会话管理通过 Smoke） |
| **Electron Desktop Workbench & Web Dashboard** | **Implemented** | `desktop/*`, `src/desktop/*`, `src/dashboard-web/*`（`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、3 级 Inspector + 只读回放 + 脱敏诊断导出） |
| **CLI Portable Packaging (WinGet / Scoop)** | **Implemented** | `scripts/build-portable-win.mjs`, `packaging/win-launcher/qling-launcher.cs`（已修复原生 SQLite 绑定缺失问题并通过实包 WinGet 符号链接 Smoke） |
| **Desktop Standalone Installer (`.exe`/`.msi` NSIS) & Auto-Updater** | **Not Implemented** | `desktop/package.json` 仅含 Electron 开发/生产渲染构建与启动脚本，未集成 `electron-builder` 安装包构建与自动更新签名链 |

---

## C. 确认缺陷与修复清单（Reproduce → Root Cause → Minimal Fix → Regression）

| ID | 等级 | 代码位置 | 复现与根本原因 | 实际修复内容 | 验证结果 |
|---|---|---|---|---|---|
| **F-01** | **P0 Critical** | `src/desktop/workspace-service.ts` | **复现**：在工作区内创建指向外部目录的 Windows Junction（`escaped-link`），调用 `readWorkspaceFileSafe` 与 `listWorkspaceTree`。**根因**：仅使用词法 `path.resolve`/`path.relative`，未调用 `realpath` 校验真实目标路径是否在 `realpath(workspaceDir)` 内，导致符号链接/Junction 可越界读取宿主机任意文件并绕过敏感文件名规则。 | 在 `listWorkspaceTree` 与 `readWorkspaceFileSafe` 中增加 `lstat` + `realpath` 真实路径边界核验（`isRealPathInsideRoot`），并对解析后的真实相对路径二次执行 `isSensitiveWorkspaceFile` 检查，统一从已核验的 `realTarget` 读取字节。 | `tests/unit/qling-10-remediation.test.mjs` Test 1（修复前 FAIL → 修复后 **PASS**） |
| **F-02** | **P0 Critical** | `scripts/build-portable-win.mjs` | **复现**：执行 `build-portable-win.mjs` 生成 `dist-portable/qling-win-x64.zip` 并运行 `portable-launcher.smoke.test.mjs`。**根因**：npm `allowScripts` 安全策略静默跳过 `npm rebuild better-sqlite3` 且仍返回退出码 `0`，同时 `--skip-node` 误跑 `qling.exe` 自检，导致便携包缺失 `better_sqlite3.node`，用户解压运行即崩溃（`Could not locate the bindings file`）。 | 增加 `better_sqlite3.node` 存在性检查、`prebuild-install`/宿主同 ABI 原生模块兜底复制、打包阶段 `new Database(':memory:')` 强制自检，以及 `--use-host-node` 与 `--skip-node` 对应启动器自检分支；并为 `portable-launcher.smoke.test.mjs` 的 Windows 临时目录清理补齐 `maxRetries: 5`。 | 实包构建 `qling-win-x64.zip`（59.2 MB）+ `tests/smoke/portable-launcher.smoke.test.mjs` **2/2 PASS** |
| **F-03** | **P1 High** | `src/desktop/host.ts` | **复现**：打开未受信仓库工作区时启动 Desktop Host。**根因**：`loadEnvFiles` 无条件加载 `workspaceDir/.env`，未校验工作区信任状态，也未过滤特权变量（如 `QLING_TRUST_ALL_WORKSPACES=true`、`QLING_COMPUTER_USE_DRIVER_PATH`、`NODE_TLS_REJECT_UNAUTHORIZED=0`、`OPENAI_BASE_URL`）；且模块顶层无条件执行 `main()` 导致无法在测试中安全导入。 | 重构并导出 `loadHostEnvFiles`：未受信工作区完全忽略 `workspaceDir/.env`；已受信工作区亦严格拦截 10 项安全/运行时控制环境变量；顶层入口加 `isDirectRun` 守卫。 | `tests/unit/qling-10-remediation.test.mjs` Test 2 + Electron `desktop:smoke` **PASS** |
| **F-04** | **P1 High** | `desktop/electron/main.cjs` | **复现**：审计全部 12 个 `ipcMain.handle` 通道。**根因**：仅 `qling:rpc` 与 `pick-files` 校验了 `requireWorkbenchFrame`，其余通道（含可触发 `autoSend: true` 自动执行指令的 `qling:quick-ask:submit`，以及直接调用 `fs.existsSync` + `shell.showItemInFolder` 的 `reveal-in-folder`）缺少发送方主框架校验，且 `reveal-in-folder` 未拦截 `\\attacker\share` UNC 网络路径（Windows NTLM 哈希外泄风险）。 | 新增 `requireAuthorizedDesktopFrame` 与 `isSafeLocalRevealPath`（拒绝 `\\`/`//` UNC 路径），为全部 12 个 `ipcMain.handle` 通道补齐主框架身份校验。 | `tests/unit/qling-10-remediation.test.mjs` Test 3 + Electron `desktop:smoke` **PASS** |
| **F-05** | **P2 Medium** | `src/providers/llm-client.ts` & 依赖树 | **复现**：`npm audit --omit=dev` 检出 `axios -> follow-redirects@1.16.0` 高危跨域重定向凭据头泄露通告（`GHSA-q3jh-wrc6-jgq8` 等）；检查 `LlmClient.buildClient` 发现仅托管供应商设置了 `maxRedirects: 0`。 | 在 `src/providers/llm-client.ts` 中对所有携带 `apiKey` 或托管鉴权的客户端统一强制 `maxRedirects: 0`，从调用层阻断任何跨源 HTTP 重定向转发 `Authorization: Bearer` 头（避免破坏性 `--force` 升级依赖）。 | `tests/unit/qling-10-remediation.test.mjs` Test 4 + 全仓 2062 单测 **PASS** |
| **F-06** | **P2 Medium** | `packaging/win-launcher/qling-launcher.cs` & `tests/smoke/portable-launcher.smoke.test.mjs` | **复现**：在本机配置有 `QLING_LLM_PROVIDER` / `MISTRAL_API_KEY` 时运行便携包实包 Smoke。**根因**：① C# 启动器 `qling.exe` 未绑定 Windows Job Object，被父进程终止时 `runtime\node.exe` 成为孤儿进程残留并锁死临时目录句柄；② 实包 Smoke 未过滤宿主机 `*_API_KEY`/`QLING_LLM_*` 导致误进 TUI 阻塞，且未覆盖 `codex/first-run-auth` 分支新增的 `LLM_CONNECTION_REQUIRED` 预检码。 | 在 `qling-launcher.cs` 中创建并绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 作业对象确保子进程随 `qling.exe` 同步退出；在 `portable-launcher.smoke.test.mjs` 中隔离宿主机 LLM 密钥变量、兼容 `LLM_CONNECTION_REQUIRED` 引导并优化临时目录回收。 | 实包构建 + `tests/smoke/portable-launcher.smoke.test.mjs` **2/2 PASS (`7.86s`)** |

---

## D. 实际修改文件与回滚方案

1. `src/desktop/workspace-service.ts`：`realpath` 工作区越界拦截与真实路径敏感文件检查。
2. `src/desktop/host.ts`：`loadHostEnvFiles` 工作区信任门禁、特权环境变量黑名单与 `isDirectRun` 入口守卫。
3. `desktop/electron/main.cjs`：全量 IPC 通道帧级鉴权与 Windows UNC 路径拦截。
4. `src/providers/llm-client.ts`：所有带凭据 LLM 请求强制 `maxRedirects: 0`。
5. `scripts/build-portable-win.mjs`、`packaging/win-launcher/qling-launcher.cs` & `tests/smoke/portable-launcher.smoke.test.mjs`：Windows 便携包 `better-sqlite3` 原生绑定兜底 + `:memory:` 自检 + `qling.exe` Win32 Job Object 防孤儿进程 + 宿主机密钥环境变量隔离。
6. `tests/unit/qling-10-remediation.test.mjs`：新增 F-01..F-05 专项回归测试。

- **兼容性与回滚**：全部修改均为安全收敛与打包修复，不改变任何合法用户工作流与公开 API；可通过工作区备份补丁或对上述文件逐个 `git checkout` / `git revert` 安全回滚。

---

## E. 全系统严格测试矩阵（区分 PASS / FAIL / BLOCKED / NOT RUN / NOT APPLICABLE）

| 测试套件 / 门禁 | 总数 | PASS | FAIL | SKIP / NOT RUN | 耗时 / 实测详情 |
|---|---|---|---|---|---|
| **全仓单元测试 (`tests/unit/*.test.mjs`, 275 文件)** | 2062 | **2060** | **0** | 2 (SKIP) | `66.79s`（含 Core 5.0、Qling 9.0、10.0 修复单测全部通过） |
| **全仓 Smoke / E2E 测试 (`tests/smoke/*.test.mjs`)** | 78 | **76** | **0** | 2 (SKIP) | `238.2s`（CLI、ACP、Guard PII/权限、MCP HTTP、Daemon、Goal/Resume） |
| **实包便携构建 + WinGet 符号链接 Smoke** | 2 | **2** | **0** | 0 | 生成真实 `qling-win-x64.zip`（59.2 MB）并解压通过 WinGet 软链启动与 SQLite 校验 |
| **Web Dashboard 组件测试 (`dashboard:test`)** | 21 | **21** | **0** | 0 | `4.63s`（Vitest） |
| **Desktop Workbench 组件测试 (`desktop:test`)** | 18 | **18** | **0** | 0 | `2.06s`（Vitest：含 400 事件分页、L1-L3 Inspector、只读回放、脱敏导出） |
| **Desktop Host & 故障注入 (`desktop-host` + `fault-injection`)** | 10 | **10** | **0** | 0 | `2.89s` |
| **Windows 11 Electron 40.9.3 生产构建 + 实机 Smoke** | 1 | **1** | **0** | 0 | `QLING_DESKTOP_SMOKE_OK`（`consoleErrors: 0`, `hasNodeLeak: false`） |
| **Computer Use 8.0 隔离窗口实机验收 (`cua-driver 0.21.0`)** | 6 | **6** | **0** | 0 | 后台点击、文本写入、陈旧快照拦截、窗口移动漂移拦截 100% 通过 |
| **Qling 9.0 双轨基准 + 320 页 PDF / 10 并发压力测试** | 2 | **2** | **0** | 0 | 50 步 DAG + 120 页/320 页 PDF + XLSX/PPTX + DOCX 手术式编辑 + 10 并发使命 |
| **静态与打包契约 (`build` / `dep:layers --strict` / `entry:check` / `validate:packaging`)** | 4 | **4** | **0** | 0 | `367` src 文件，`forbidden reverse edges: 0`；72 命令 / 81 帮助项一致 |
| **在线真实大模型随机轨迹评测 (`eval-agent-coding`, `eval-llm`)** | — | — | — | **NOT RUN** | 未启用 `QLING_EVAL_LLM` 以避免消耗外部在线配额与非确定性外部网络依赖 |
| **Desktop 独立安装包 (`.exe`/`.msi`) 与自动更新测试** | — | — | — | **NOT APPLICABLE** | 桌面端独立安装包构建器（如 `electron-builder`）尚未实现 |

---

## F. 性能与资源实测基线

| 测量项 | 实测数据 | 评估结论 |
|---|---|---|
| **TypeScript + Dashboard Vite 全量生产构建** | Dashboard Vite `1.07s`；Desktop Vite `641ms` | 构建极快，无退化 |
| **Electron 40.9.3 桌面端冷启动至可交互 (`coldStartToInteractiveMs`)** | **`1902 ms`**（Host 就绪 `1161 ms`，`app.bootstrap` RPC `195 ms`） | 响应迅速 |
| **Electron 主进程内存占用** | RSS **`142 MB`**，Heap Used **`6 MB`** | 内存轻量稳定 |
| **长文档解析吞吐（PDF）** | 120 页冷解析 `271 ms` → SHA-256 缓存热解析 **`1 ms`**（`271x`）；**320 页冷解析 `451 ms`**（精确命中第 297 页） | 高吞吐、低内存（RSS `63 MB`，Heap `13 MB`） |
| **10 并发 Mission 原子创建与优先级调度** | **`38 ms`**（500 次混合记忆检索 `recall@5 = 1.0`, `mrr = 1.0`, 泄漏 `0`） | 无锁死或状态损坏 |

---

## G. 剩余风险与诚实边界

1. **无未解决 P0 / 核心流程 P1**：本次发现的 2 项 P0（工作区符号链接越界、便携包 `better-sqlite3` 原生绑定缺失）与 2 项 P1（未受信工作区 `.env` 注入、Electron IPC 帧校验与 UNC 泄露面）均已修复并建立自动化回归门禁。
2. **依赖层剩余通告（P2 已缓解）**：`package-lock.json` 中 `axios@1.19.0 -> follow-redirects@1.16.0` 与 `zod@3.25.76`（`<4.6.6`）在官方 `npm audit` 仍有通告；`follow-redirects` 重定向凭据泄露已通过在 `llm-client.ts` / `session-supervisor.ts` / `discovery-registry.ts` 强制 `maxRedirects: 0` 阻断，后续可在独立大版本窗口评估迁移 `zod@4`（破坏性主版本升级）或升级 `follow-redirects`。
3. **环境与功能边界**：
   - **桌面端安装包**：CLI 已具备完整可验证的 Windows 便携包（`qling-win-x64.zip` + `qling.exe`），但 Electron 桌面端尚无独立 NSIS/MSI 安装器与代码签名更新链（`Not Implemented`）。
   - **长文档渲染与 OCR 外部工具**：本机未安装 LibreOffice (`soffice`) 与 `tesseract` CLI，DOCX 未渲染时严格返回 `pageCountRendered: false`，扫描 PDF 输出明确 `scannedPages` 告警。
   - **跨平台与在线 LLM 覆盖**：POSIX 负 PGID 终止分支与在线真实大模型长轨迹评测需在 Linux/macOS CI 与开启 `QLING_EVAL_LLM` 的环境中补充执行。

---

## H. 发布结论（Release Qualification Verdict）

### 结论：**`CONDITIONALLY READY`**

**判定依据**：
1. **为什么不是 `NOT READY`**：所有已发现的 P0/P1 安全与打包阻断缺陷均已根因修复并通过可复现回归测试；全仓 **2060/2062 单测通过（0 失败）**、**76/78 Smoke 通过（0 失败）**、分层架构 `0` 逆向边、CLI Windows 便携包（`qling.exe` + SQLite 原生绑定）与 Electron 40.9.3 Windows 11 桌面工作台实机启动全部验证通过。
2. **为什么是 `CONDITIONALLY READY` 而非无条件全形态 `READY`**：
   - **CLI / Daemon / SDK / 本地 Electron 工作台形态已具备发布质量**（需在发布流水线将 `packaging/winget` 与 `scoop` 清单从 `1.4.1` 同步至 `1.5.0` 并运行 `validate:packaging:release`）；
   - 若发布目标包含**面向终端用户的独立 Electron Windows 安装包（`.exe`/`.msi`）**、**扫描型 PDF 原生 OCR**或**在线 LLM 随机基准签收**，则需先补齐 `electron-builder` 打包签名链、捆绑/配置 OCR 与 LibreOffice 渲染器，并在开启 `QLING_EVAL_LLM` 的流水线完成在线基准复验。
