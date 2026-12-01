# Qling GUI 设计系统、交互规范与后端事件映射文档

> 版本：v2.0 · 日期：2026-11-19  
> 适用模块：`src/dashboard/types.ts`、`src/dashboard-server.ts`、`src/dashboard-web/`

---

## 1. 设计原则与 Design Tokens

延续 Qling 克制的工业控制台美学（克制渐变、无泛滥玻璃拟态、高对比度可读性、键盘优先），扩展 **Dark（默认深松墨绿）** 与 **Light（浅纸墨绿）** 双主题体系：

### 1.1 色彩与语义 Tokens（`styles.css`）
| Token | Dark 主题值 | Light 主题值（`:root[data-theme="light"]`） | 用途 |
| :--- | :--- | :--- | :--- |
| `--ground` | `#07110d` | `#f5f7f5` | 主工作台画布 |
| `--ground-deep` | `#040a07` | `#ebefec` | 外层背板 |
| `--surface` | `#0b1711` | `#ffffff` | 卡片、输入框、抽屉底色 |
| `--surface-raised` | `#102119` | `#f0f4f1` | 悬浮、选中行、二次确认区 |
| `--line` / `--line-strong` | `rgba(183,222,196,.13/.24)` | `rgba(20,45,30,.12/.24)` | 细分隔线与边框 |
| `--ink` / `--muted` / `--dim` | `#e8efe9` / `#a7b8ac` / `#87998c` | `#111c16` / `#47594e` / `#64786b` | 主正文、次级文本、辅助标签 |
| `--primary` / `--primary-soft` | `#66d58b` / `#a6eab9` | `#15803d` / `#166534` | 就绪状态、确认动作、焦点高亮 |
| `--warning` / `--error` / `--info` | `#e7b65f` / `#f095a2` / `#9cc4ad` | `#b45309` / `#be123c` / `#0f766e` | 警告/等待授权、失败/危险、阶段信息 |

### 1.2 字体、间距、动效与无障碍规范
* **字体**：Sans 使用 `"Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif`（适配 Windows 11 清晰度）；Mono 使用 `"Cascadia Mono", "JetBrains Mono", Consolas, monospace`。
* **动效**：统一 `--ease-out: cubic-bezier(.16, 1, .3, 1)`，过渡时长 150ms–220ms，并尊重 `prefers-reduced-motion: reduce`。
* **交互与无障碍**：所有按钮/列表项保有 `:focus-visible` 外框、roving `tabIndex` 键盘漫游、`Esc` 层级回退及紧凑视口模态 `inert` 隔离；所有危险操作保留二次内联确认。

---

## 2. 信息架构与三栏工作台布局

1. **顶部命令栏（Header + TrustLine + SummaryStrip）**
   * 展示连接状态（`Daemon` / `Local`）、当前权限模式、会话 Token 统计、**折叠/展开会话栏**开关、**深色/浅色主题**切换、**刷新**按钮。
   * 提供三项**工作台检查器抽屉入口**：**授权与安全**、**文件与成果**、**系统诊断**。
2. **三栏主区域（`workbench`）**
   * **左栏（`SessionRail`，可折叠）**：展示最近会话、轮次、Token 消耗、`qling --resume <id>` 一键复制。
   * **中栏（`TaskExplorer`）**：任务搜索（`/` 聚焦）、类型（Mission / Loop / Workflow）与状态（进行中 / 仅失败 / 全部）过滤、实时队列渲染。
   * **右栏（`DetailPane`）**：展示任务指标、推理策略 tier、计划进度、完成判定、**安全控制按钮（暂停/恢复/取消/重试）**，以及**结构化任务执行时间线**（按真实事件区分为 `PLAN` 计划、`TOOL` 工具调用、`RESULT` 结果、`ERROR` 异常、`VERDICT` 完成判定、`EVENT` 系统状态，支持展开详细数据）。
3. **按需检查器抽屉（`InspectorDrawer`）**
   * **授权与安全**：展示 `/api/permissions` 规则表、高风险拦截策略，并提供全局 `AgentLoop` 暂停 / 恢复控制。
   * **文件与成果**：展示 `/api/workspace/artifacts` 扫描的真实工作区报告/规范/沙箱 Artifact 列表、文件大小、路径复制与安全纯文本/Markdown 预览。
   * **系统诊断**：展示 `/api/system/overview`（Node 版本、平台、内存占用、Daemon 健康度、当前会话轮次与 Token、本地安全边界声明）。

---

## 3. GUI 与 Agent 后端事件及 REST 映射表

| GUI 模块 / 交互 | 后端 API 端点 | 后端真实数据源 | 安全与降级规则 |
| :--- | :--- | :--- | :--- |
| 顶部状态 / 摘要 / 左栏 / 中栏队列 | `GET /api/dashboard/snapshot` | `MissionManager`、`listLocalSessionTasks`、`WorkflowRuntime`、`MetricsCollector`、`AgentLoop.getRuntimeSnapshot()` | `If-None-Match` ETag 304 缓存（750ms）；异常时保留上次快照并提示重连 |
| 任务详情与执行时间线 | `GET /api/tasks/:kind/:id` | Mission 日志 / `AgentLoop.getRecentRunTrace()` / Workflow 检查点历史 | `useTaskDetail` 按 `selectionId` 丢弃慢响应，防止切换任务时数据错位 |
| 暂停 / 恢复 / 取消 / 重试 | `POST /api/tasks/:kind/:id/:action` | `Daemon /missions/:id/:action` 或本地 `MissionManager` / `cancelLocalSessionTask` | 取消需内联二次确认；Daemon 离线时禁止虚假重试（返回 503） |
| 全局暂停 / 恢复控制 | `POST /api/control/pause` / `resume` | `AgentLoop.emit("control_signal", ...)` | 同源校验，仅 `127.0.0.1` 可调用 |
| 授权策略与规则面板 | `GET /api/permissions` | `buildLocalPermissionsReport()`（`PermissionMatrix` + env 策略） | 仅暴露规则模式与决策，绝不下发 API Key |
| 文件与成果工作区 | `GET /api/workspace/artifacts` | 受限扫描工作区 `docs/` 与本地 `artifacts/sha256`（仅 `.md`/`.txt`/`.json`/`.png` 元数据） | 严格拒绝目录穿越与 `.env`/凭据文件；文本预览截断至 600 字符 |
| 会话级轨迹检查 | `GET /api/sessions/:id/trace` | `AgentLoop.getRecentRunTrace(sessionId)` / `MetricsCollector` | 自动规范化为 `DashboardToolTraceItem[]`（`plan`/`tool_call`/`error`/`verdict`/`event`） |
| 系统与运行状态诊断 | `GET /api/system/overview` | `process` 运行时、`AgentLoop.getSessionStats()`、`buildLocalPermissionsReport()` | 不含环境变量与密钥明文 |
