# Qling Desktop GUI 设计系统、交互规范与后端事件映射规范

> 版本：v3.0（Codex / Claude Desktop 原生桌面架构）  
> 日期：2026-11-19  
> 目标平台：Windows 11 x64（Electron 40 + React 19 + Node.js Desktop Host）

---

## 1. 产品定位与视觉语言

Qling Desktop 定位为 **Codex / Claude Desktop 风格的个人智能化 AI Agent 桌面工作台**：
- 不是普通聊天网页，也不是只读监控仪表盘；
- 面向真实工程与个人自动化任务：在一个克制、高信噪比、响应迅速的原生 Windows 11 窗口中，清晰呈现 **对话、计划、工具调用、高风险授权、文件变更 Diff、Mission 后台任务与系统设置**。

### 1.1 Design Tokens（`desktop/src/styles/tokens.css`）

| Token 分类 | Token 名 | Dark（暖炭黑 Obsidian，默认） | Light（暖纸白 Alabaster） | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| **画布层级** | `--bg-app` | `#141413` | `#faf9f5` | 主对话与内容画布 |
| | `--bg-sidebar` | `#1a1917` | `#f2f0e8` | 左侧导航与会话栏 |
| | `--bg-surface` | `#1f1e1c` | `#ffffff` | 输入框、工具卡片、审批卡片、代码头 |
| | `--bg-elevated` | `#282623` | `#ebe8de` | 悬浮菜单、选中态、模态层 |
| **边框与分割** | `--border-subtle` | `rgba(255,255,255,0.08)` | `rgba(20,20,19,0.09)` | 1px 细分割线 |
| | `--border-strong` | `rgba(255,255,255,0.16)` | `rgba(20,20,19,0.18)` | 激活边框、输入框聚焦态 |
| **文字层次** | `--text-primary` | `#eceae4` | `#1a1917` | 正文、标题 |
| | `--text-secondary` | `#a8a49c` | `#57534e` | 次级标签、元信息 |
| | `--text-tertiary` | `#78746c` | `#857f77` | 时间戳、占位符、辅助说明 |
| **强调与语义** | `--accent` | `#d97757` | `#c45d3b` | 主操作按钮、激活态（克制暖赤陶） |
| | `--status-ok` | `#4ade80` | `#15803d` | 已完成 / 已通过 |
| | `--status-warn` | `#f59e0b` | `#b45309` | 等待授权 / 暂停 / 重试 |
| | `--status-err` | `#f87171` | `#dc2626` | 失败 / 拒绝 / 高风险 |
| | `--status-info` | `#60a5fa` | `#2563eb` | 规划中 / 执行中 |
| **排版与尺度** | `--font-sans` | `"Segoe UI Variable", "Microsoft YaHei UI", system-ui, sans-serif` | 同左 | Windows 11 高 DPI 清晰渲染 |
| | `--font-mono` | `"Cascadia Mono", "JetBrains Mono", Consolas, monospace` | 同左 | 代码、Diff、命令、参数 |
| | `--radius-sm/md/lg` | `6px / 10px / 14px` | 同左 | 按钮 / 卡片 / 输入容器 |
| | `--dur-fast/base` | `120ms / 180ms` (`cubic-bezier(.16,1,.3,1)`) | 同左 | 克制动效，遵循 `prefers-reduced-motion` |

### 1.2 视觉红线约束
1. 禁止滥用渐变、玻璃拟态或花哨背景动画；
2. 禁止堆砌无意义的 KPI 卡片墙（SaaS 仪表盘风格）；
3. 所有交互控件保留明确 `:focus-visible` 焦点环与键盘快捷键；
4. Windows 11 `titleBarOverlay` 背景与图标色在切换 Dark/Light 主题时通过 `window.qlingDesktop.setThemeOverlay(theme)` 实时同步。

---

## 2. 三栏原生桌面布局与核心界面

1. **原生自定义标题栏（`38px`，`-webkit-app-region: drag`）**
   - 左侧：折叠/展开侧栏按钮、当前工作区目录选择胶囊（显示文件夹名与当前 Git 分支，点击弹出原生目录选择器）。
   - 中间：当前会话标题 + 9 态实时运行状态徽章。
   - 右侧（衔接 Win11 原生最小化/最大化/关闭按钮）：快捷命令 `Ctrl+K`、新建窗口、深浅主题切换、折叠/展开右侧检查器（含待审批/变更计数徽标）。
2. **左栏（可折叠，可拖拽调宽 `210px–380px`）**
   - 顶部主 CTA：`+ 新建对话`（`Ctrl+N`）。
   - 5 项清晰视图导航：`对话工作台`、`Mission 任务中心`、`文件与成果`、`授权与审计`、`设置与系统`。
   - 会话搜索框 + 真实会话历史列表（支持后台运行指示点、标题、轮次、相对时间、一键分叉/删除）。
3. **中栏（Codex / Claude 风格对话与执行主舞台）**
   - **严格分块的消息流（Structured MessagePart）**：
     - `user`：用户输入 + 附件文件芯片 + 复制 / 编辑重发；
     - `thinking` / `plan`：来自后端真实 `thinking` / `decisionStage` 事件的可折叠推理与计划块（**严禁伪造思考链**）；
     - `tool_call`：统一工具卡片（工具图标、名称、目标摘要、状态、耗时、可展开入参/结果/错误原因）；
     - `approval`：内联高风险审批卡片（展示真实 `ApprovalRequest` 的工具名、原因、风险级别、参数明细，以及 **批准本次 / 拒绝** 按钮）；
     - `recovery`：异常与恢复提示条（真实绑定 `applyRecoveryAction('retry'|'next'|'edit'|'cancel')`）；
     - `assistant`：纯 React GFM Markdown 渲染（标题、列表、表格、引用、带语言标签与一键复制的代码块、可点击本地文件路径）+ 复制 / 重新生成 / 回退操作。
   - **底部 Composer**：
     - 多行自适应输入框（`Enter` 发送、`Shift+Enter` 换行、粘贴/拖拽文件）；
     - 原生文件/图片附件按钮、模型/Provider 快速切换器、模式切换（`Agent 询问` / `Plan 只读规划` / `Auto 自动允许`）、真实上下文 Token 占用条（含一键 `/compact`）、发送/中止生成按钮。
4. **右栏检查器（可折叠，可拖拽调宽 `280px–540px`）**
   - Tab 1 `执行时间线`：9 态真实执行时间线 + 阶段过滤 + 完整原始事件展开；
   - Tab 2 `工具与授权`：待处理授权队列 + 当前会话工具轨迹 + 授权审计日志；
   - Tab 3 `文件与变更`：实时 `git status` / 逐行彩色 `git diff` + Agent 产物 Artifact + 文件预览与资源管理器定位；
   - Tab 4 `上下文`：真实 Token 用量（prompt/completion/total/窗口占比）、活跃工具数、MCP、Skills、工作区安全边界。

---

## 3. 安全 IPC 契约与后端事件映射表

### 3.1 进程安全边界
- **Electron Renderer**：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、严格 CSP，仅通过 `window.qlingDesktop` 访问白名单 API。
- **Electron Main (`desktop/electron/main.cjs`)**：仅负责原生窗口、系统托盘、快捷窗、原生文件对话框与子进程托管；不暴露 `ipcRenderer`、不传递环境变量或 API Key。
- **Node Desktop Host (`src/desktop/host.ts`)**：通过私有 `stdin/stdout` NDJSON JSON-RPC 2.0 与 Electron Main 通信，内部日志全部重定向到 `stderr`。

### 3.2 9 态任务时间线与真实后端事件映射

| 界面规范状态 | 中文标签 | 真实后端数据源（`AgentLoop` / `ExecutionEventBus` / `ApprovalGate`） |
| :--- | :--- | :--- |
| `queued` | 等待执行 | `ExecutionEvent.status === "queued"` 或请求已入队尚未 `run_started` |
| `planning` | 正在规划 | `ExecutionEvent.decisionStage ∈ {understand, gather, analyze, plan_decide}` 或 `thinking` 事件或 `planMode` 活跃 |
| `running` | 正在执行 | `ExecutionEvent.status === "running"`、`tool_start`、`response_delta` |
| `awaiting_approval` | 等待授权 | `DesktopChannel.requestApproval(ApprovalRequest)` 挂起中 / `ExecutionEvent.status === "awaiting_approval"` |
| `paused` | 暂停 | `recovery_paused` / `ExecutionEvent.status === "paused"` / `pauseActiveRun()` |
| `retrying` | 重试 | `model_retry` / `model_fallback` / `repair` / `ExecutionEvent.status === "recovering"` |
| `failed` | 执行失败 | `RunOutcome.status === "failed"` / `tool_result(isError=true)` / `ExecutionEvent.status === "failed"` |
| `succeeded` | 已完成 | `RunOutcome.status === "succeeded"` / `ExecutionEvent.status === "succeeded"` |
| `canceled` | 已取消 | `RunOutcome.status === "canceled"` / `cancelActiveRun()` / `ExecutionEvent.status === "canceled"` |

### 3.3 完整 RPC 方法与推送事件清单

| 分类 | RPC 方法（Renderer -> Main -> Node Host） | 推送事件（Node Host -> Main -> Renderer，均含 `sessionId`） |
| :--- | :--- | :--- |
| **应用与工作区** | `app.bootstrap`, `workspace.set`, `workspace.tree`, `workspace.readFile`, `workspace.gitDiff`, `workspace.artifacts` | `workspace.changed` |
| **会话管理** | `session.list`, `session.create`, `session.load`, `session.delete`, `session.fork`, `session.rewind`, `session.compact`, `session.trace` | `session.updated` |
| **对话与执行** | `chat.send`, `chat.cancel`, `chat.pause`, `chat.recoveryAction`, `chat.regenerate` | `chat.run_started`, `chat.delta`, `chat.thinking`, `tool.start`, `tool.result`, `execution.event`, `run.notice`, `run.recovery_paused`, `chat.run_finished` |
| **工具授权闭环** | `approval.list`, `approval.resolve`, `approval.audit` | `approval.request`, `approval.resolved` |
| **模型与运行模式** | `agent.setModel`, `agent.setMode`, `agent.setPermissionMode` | `session.updated` |
| **Mission 中心** | `mission.list`, `mission.create`, `mission.detail`, `mission.action` | `mission.updated` |
| **设置与系统** | `settings.get`, `settings.saveProvider`, `settings.testConnection`, `mcp.list`, `mcp.presets`, `mcp.addPreset`, `mcp.addCustom`, `mcp.toggle`, `mcp.remove`, `skills.list`, `skills.read`, `permissions.get`, `permissions.explain`, `memory.report`, `memory.search`, `system.doctor`, `system.overview` | — |
