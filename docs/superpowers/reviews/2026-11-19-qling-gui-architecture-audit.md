# Qling 现有 GUI 与桌面交互架构深度审查报告

> 审查日期：2026-11-19（桌面端升级重构基线）  
> 仓库根目录：`D:\Projects\Active\AI\qling`  
> 当前分支：`codex/first-run-auth`（基线提交 `ed75f6519f66d98ba6a5c28b25a00782282f80d3`）  
> 目标平台：Windows 11 x64  
> 可恢复检查点：`.superpowers/checkpoints/pre-desktop-{head.txt,status.txt,working.patch}`

---

## 1. 核心前提核实与 REA 工具适用性说明

### 1.1 真实代码库状态审查
经直接读取 `package.json`、`tsconfig.json`、`scripts/dep-layers.mjs`、`src/` 全量模块与现有 `src/dashboard-web/`：
1. **Qling 此前不存在原生桌面外壳**：此前仅有两套前端界面——全屏终端 TUI（`src/tui/fullscreen.ts` + `src/tui/streaming-repl.ts`）以及浏览器打开的本地只读/任务监视页（`src/dashboard-server.ts` 绑定 `127.0.0.1:9999` + `src/dashboard-web/`）。
2. **上一轮 Web Dashboard 升级的根本错位**：上一轮仅把任务监控网页加了抽屉与浅色主题，并未提供 **Codex / Claude Desktop 级别的原生 Windows 桌面应用**，且缺少桌面端实时交互对话、流式输出、实时工具审批弹窗、代码 Diff 检视、文件树工作区、设置中心与系统托盘/快捷唤起。
3. **关键底层工程约束（Native Addon ABI 隔离）**：
   - Qling 后端强依赖 5 处 `better-sqlite3@12.9.0`（`cognitive-index.ts`、`memory-card-index.ts`、`semantic-index.ts`、`event-journal.ts`、`session-scheduler.ts`）以及 `@ast-grep/napi@0.45.0`，均为面向系统 Node `v22.23.3` 编译的原生二进制扩展。
   - 若在 Electron 主进程内直接 `import` `AgentLoop`，Electron 内置 Node ABI 与系统 Node ABI 冲突会导致原生模块加载失败；若改用 `@electron/rebuild` 重编原生模块，则会破坏 CLI (`qling`) / TUI / 全部 `node --test` 单测。
   - **结论**：必须采用 **Electron 主进程 + 独立 Node.js Desktop Host 子进程（私有 Stdio NDJSON JSON-RPC 2.0）** 架构（与 `asyncat` / Codex Desktop 相同的本地前后端进程解耦模式），既保留原生 Windows 11 桌面窗口与安全沙箱，又实现零 ABI 冲突、零端口占用与零 CLI 回归。
4. **严格依赖分层门禁**：`scripts/dep-layers.mjs --strict` 强制检查 `foundation(0) <- core-services(1) <- domain(2) <- agent-runtime(3) <- adapters(4) <- presentation(5) <- cli(6)` 单向依赖。新增后端桥接层放入 `src/desktop/` 并归类于 `adapters(4)` 层，原生 Electron 外壳与桌面前端放入独立 `desktop/` 目录，可保持 0 条禁止反向边且不污染 `@qlingzzy/qling` CLI npm 发布包。

### 1.2 REA（Reverse Engineer Anything）边界说明
根据 `C:\Users\Lenovo\.gemini\config\skills\reverse-engineer-anything\SKILL.md` 规范：
> *"Skip REA for ordinary source-repository architecture analysis."*

由于本机拥有 Qling 完整可读写源码及全部测试脚本，REA 反编译工具不适用于源码仓库静态分析；本次采用等效的源码级调用链审查、事件总线追踪、分层依赖分析与自动化测试基线验证，不虚构任何 REA 执行结果。

---

## 2. Qling 当前架构与桌面升级架构对比图

```mermaid
flowchart TB
  subgraph Current["现有形态（CLI/TUI + 浏览器任务页）"]
    TUI["Fullscreen TUI (src/tui/streaming-repl.ts)"]
    Web["浏览器 Web Dashboard (src/dashboard-web/ · 127.0.0.1:9999)"]
    Srv["DashboardServer (HTTP 轮询, 无对话/无审批闭环)"]
  end

  subgraph DesktopNew["升级目标：Qling Desktop (Codex/Claude 风格原生 Windows 11 桌面端)"]
    Win["Electron 40 主进程 (desktop/electron/main.cjs)\n自定义标题栏 · 系统托盘 · 快捷唤起 · 多窗口 · 原生文件对话框"]
    Preload["Preload 沙箱桥 (desktop/electron/preload.cjs)\ncontextIsolation=true · sandbox=true · contextBridge 白名单"]
    UI["React 19 桌面工作台 (desktop/src/)\n三栏可调宽/折叠 · 对话流式渲染 · 工具卡片 · 实时审批 · 时间线 · Diff · Mission · 设置"]
    Host["Node.js Desktop Host 子进程 (dist/desktop/host.js)\n私有 Stdio NDJSON JSON-RPC · 凭据隔离 · 多会话监督"]
  end

  subgraph Core["Qling 既有成熟内核（100% 复用，零重写）"]
    Loop["AgentLoop (src/agent-loop.ts)\nresponse_delta / thinking / tool_start / tool_result"]
    Bus["ExecutionEventBus & RunTraceStore"]
    Gate["ApprovalGate & ToolPipeline (src/guard/approval.ts)"]
    Sess["SessionRegistry (~/.qling/sessions/*.json)"]
    Miss["MissionManager & WorkflowRuntime"]
    SQLite[("better-sqlite3 (memory / journal / scheduler)")]
    Ext["Providers / MCP Store / Skills Registry / Doctor / Memory"]
  end

  Win <--> Preload <--> UI
  Win <--> |"Stdio NDJSON JSON-RPC (无开放端口)"| Host
  Host --> Loop
  Host --> Bus
  Host --> Gate
  Host --> Sess
  Host --> Miss
  Host --> Ext
  Loop --> SQLite
  TUI --> Loop
  Web <--> Srv --> Loop
```

---

## 3. 现有 GUI 组件清单与复用评估

| 既有模块 / 文件 | 当前职责 | 复用/重构结论 |
| :--- | :--- | :--- |
| `src/agent-loop.ts` | 核心会话循环、流式 `response_delta`、工具调度、模型切换、会话保存/恢复/分叉/回退、上下文压缩 | **核心复用**：直接由 `DesktopSessionSupervisor` 托管多会话实例 |
| `src/guard/approval.ts` & `src/channels/types.ts` | `ApprovalGate` 挂起 Promise + `Channel.requestApproval` 审批闭环 | **核心复用**：实现 `DesktopChannel` 形成 GUI 真实授权闭环 |
| `src/execution/types.ts` & `src/execution/event-bus.ts` | `ExecutionEvent`（10 种运行态、`decisionStage`、`toolTarget`、`durationMs`、`category`） | **核心复用**：直接驱动桌面端 9 态真实任务时间线 |
| `src/session/session-registry.ts` | 原子写入会话快照、恢复中断任务元数据 | **核心复用**：支撑桌面左侧会话列表与重启恢复 |
| `src/mission/manager.ts` | Mission 持久化、事件日志、暂停/恢复/取消 | **核心复用**：接入桌面端 Mission 任务管理中心 |
| `src/providers/presets.ts`、`src/mcp/store.ts`、`src/skills/registry.ts`、`src/permissions-report.ts`、`src/memory-report.ts`、`src/doctor.ts` | 模型预设与窗口元数据、MCP 增删改查、Skills 扫描、权限判定解释、记忆搜索、健康诊断 | **核心复用**：全部通过只读/受控 RPC 接入桌面设置中心，绝不泄露密钥 |
| `src/dashboard-server.ts` & `src/dashboard-web/` | 浏览器端本地任务监视器（21 项 Vitest + Playwright E2E） | **完整保留不破坏**：继续维护已有 `qling dashboard` 与 CI 回归通过 |

---

## 4. 后端能力与前端功能差距矩阵（升级前 vs 目标态）

| 后端真实能力 | 既有 Web Dashboard | Qling Desktop（本次目标） |
| :--- | :--- | :--- |
| 实时多轮 AI 对话与 Token 流式输出（`response_delta`） | **缺失**（仅能看历史统计） | **完整接入**：Codex/Claude 风格对话流、Markdown/表格/代码块、中止/重新生成/编辑重发 |
| 附件与图片/代码文件上下文挂载 | **缺失** | **完整接入**：原生 Electron 文件选择器 + 粘贴/拖拽附件芯片 |
| 高风险工具实时审批（`ApprovalGate` + `Channel`） | **缺失**（仅只读规则表） | **完整闭环**：对话内联审批卡片 + 审批中心队列 + 审计记录，零绕过后端 `ToolPipeline` |
| 9 态任务执行时间线（`ExecutionEventBus`） | **部分**（静态日志列表） | **完整接入**：实时推进、工具输入输出摘要、耗时、错误分类、原始事件按需展开 |
| 暂停 / 恢复 / 重试 / 换策略（`RecoveryController`） | **部分**（仅 Mission） | **完整接入**：同时支持会话级 `applyRecoveryAction` 与 Mission 级生命周期操作 |
| 文件与成果工作区（文件树、Markdown 预览、真实 `git diff`、导出） | **极弱**（仅截断 600 字） | **完整接入**：安全受限文件树、完整代码/Markdown 预览、逐行 `git diff`、导出与资源管理器定位 |
| 多会话并发切换与重启恢复（`SessionRegistry`） | **仅复制 CLI 命令** | **完整接入**：按 `sessionId` 隔离事件流，后台运行切换不串线，自动保存与重启恢复 |
| 设置与系统管理（模型、API Key 安全写入、MCP、Skills、记忆、诊断） | **仅只读诊断** | **完整接入**：凭据只写不回传、MCP/Skills/权限测试/记忆检索/Doctor 一站式管理 |
| 原生 Windows 11 体验（无边框标题栏、托盘、快捷唤起、多窗口、DPI） | **无（普通浏览器页）** | **完整接入**：Electron 40 原生外壳 + `titleBarOverlay` + 托盘 + `Ctrl+Alt+Q` Quick Ask |

---

## 5. 现有交互缺陷与性能/安全风险

1. **交互形态缺陷**：普通网页依赖用户手动开浏览器访问 `127.0.0.1:9999`，没有窗口集成、没有对话输入、无法在执行过程中批准工具调用，与 Codex / Claude Desktop 体验差距显著。
2. **多任务串线与流式重复风险**：若前端不以 `sessionId + runId` 隔离状态，切换会话时旧会话的 `response_delta` 或 `tool_result` 会污染当前会话；同时 `response_delta` 与结束后的完整 `assistant` 消息若不幂等合并会出现文本重复。
3. **长会话渲染瓶颈**：长任务包含几十次工具调用和上千行日志时，若每个工具输出都直接挂载完整 DOM 节点会导致主线程卡顿，需要采用 30ms 流式批次合并、折叠态懒挂载及长消息窗口化渲染。
4. **安全边界硬性要求**：
   - Renderer 绝对不可获得 `nodeIntegration` 或原始 API Key；
   - 文件浏览/读取接口必须严格限制在 `workspaceDir` 内（规范化路径后校验前缀并阻断 `.env`、私钥、凭证文件）；
   - 外部链接仅允许 `http:` / `https:` 协议通过 `shell.openExternal` 打开。

---

## 6. 按优先级排序的开发任务

| 阶段 | 优先级 | 核心交付 |
| :---: | :---: | :--- |
| **P0** | 最高 | 构建 `src/desktop/` Node Desktop Host（类型化协议、`DesktopChannel` 审批闭环、安全 `WorkspaceService`、加密安全 `EnvSettings`、`DesktopSessionSupervisor` 多会话隔离、`host.ts` Stdio NDJSON 服务）+ 后端全套单测与集成测试 |
| **P1** | 高 | 构建 `desktop/` Electron 40 原生 Windows 11 外壳（安全 `main.cjs` / `preload.cjs` / 托盘 / 自定义标题栏 / `--smoke` 自检）与 Codex/Claude 风格核心工作台（可调宽三栏、流式对话、结构化消息块、工具卡片、实时审批卡片、9 态执行时间线检查器） |
| **P2** | 高 | 实现高级工作区：Mission 任务中心、文件树 + Markdown/代码预览 + 真实 `git diff` + 导出工作区、全功能设置与系统管理中心、Quick Ask 快捷浮窗、`Ctrl+K` 命令面板、多窗口与重启会话恢复 |
| **P3** | 中 | 统一 Dark Obsidian / Light Alabaster 双主题与 Windows `titleBarOverlay` 联动、长会话窗口化与渲染性能优化、键盘无障碍完善、`qling desktop` CLI 入口集成、真实 Electron 启动与 10 大用户场景验收测试 |
