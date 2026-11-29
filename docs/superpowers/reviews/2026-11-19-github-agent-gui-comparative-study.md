# GitHub 成熟 AI Agent GUI 对比研究与技术选型报告

> 研究日期：2026-11-19（结合 Electron 桌面架构与源码级一手核验）  
> 方法说明：全部 5 个项目均通过 GitHub API 获取当前 `HEAD` Commit SHA 并直接阅读实际源码文件，严格区分 **README 宣称功能** 与 **源码已验证实现**，不以截图或 Star 数量作依据。

---

## 1. 研究仓库基线与源码阅读清单

| 仓库 | 地址 | 许可证 | 核验 Commit SHA | 实际阅读的源码文件 |
| :--- | :--- | :---: | :--- | :--- |
| **OpenHands** | https://github.com/OpenHands/OpenHands | `MIT` | `e1b8b60f25084a64412c3a2789a921034fc895c7` | `LICENSE`, `README.md`, `package.json`, `bin/agent-canvas.mjs`, `src/routes.ts`, `src/root.tsx` |
| **assistant-ui** | https://github.com/assistant-ui/assistant-ui | `MIT` | `aea6e313402681acd45cc23bdadcfe7d37cd2e03` | `LICENSE`, `package.json`, `packages/react/package.json`, `packages/react/src/index.ts` |
| **NexoAgent** | https://github.com/NexoBridge/NexoAgent | `Apache-2.0` | `b3ca6056d3b70fdb2768d2956e92c42ce745bf15` | `LICENSE`, `package.json`, `README.md`, `electron/main.ts`, `electron/preload.ts`, `src/App.tsx` |
| **Desktop Assistant** | https://github.com/neuronection/desktop-assistant | `Apache-2.0` | `dd97e625f48b92af43020285b6b3d8bb64e4c0ba` | `LICENSE`, `package.json`, `README.md`, `src/main/main.ts` |
| **asyncat** | https://github.com/asyncat-oss/asyncat-oss | `MIT` | `ddcaa25cbf6aabd15c7d52f95e9bb67ff99fc4f6` | `LICENSE`, `package.json`, `README.md`, `electron/main.js`, `electron/` 目录全量清单、`electron/browserHost.js` |

---

## 2. 逐仓库深度分析

### 2.1 OpenHands (`@openhands/agent-canvas`)
* **README 宣称 vs 源码验证**：
  - 宣称：多后端 Coding Agent 与工作空间协作平台。
  - 源码证实：采用 React Router v8 + TanStack Query v5 + TanStack Virtual + Monaco Editor + XTerm + Tailwind v4；通过 `src/routes.ts` 将会话（`/conversations/:id`）、启动页（`/launch`）、技能（`/skills`）、插件（`/plugins`）、MCP（`/mcp`）与设置（`/settings/*`）拆分为清晰功能域，避免把配置和任务塞进单一弹窗。
* **最值得 Qling 借鉴的 3 个设计**：
  1. 工作空间（Workspace）与会话（Thread）强绑定，文件变更与对话处于同一心智模型；
  2. 将会话、任务、技能、MCP、设置按清晰导航域隔离；
  3. 长轨迹采用虚拟/窗口化渲染避免 DOM 膨胀。
* **兼容性、复杂度与取舍**：MIT 兼容；但引入 Python `uvx`、Monaco、XTerm 与 Tailwind/HeroUI 全家桶过于沉重，**不适合直接照搬依赖**，仅吸收其工作空间+分域导航架构。

### 2.2 assistant-ui (`@assistant-ui/react`)
* **README 宣称 vs 源码验证**：
  - 宣称：面向 AI 对话与工具调用的可组合 React UI 原语库。
  - 源码证实：`packages/react/src/index.ts` 将运行时拆分为 `ThreadRuntime`、`MessageRuntime`、`MessagePartRuntime`、`ComposerRuntime`、`AttachmentRuntime`，核心在于把助手的一轮输出拆分为独立类型化 `MessagePart`（文本、推理、工具调用、工具结果、附件），而非整段拼接字符串；并通过选择器订阅减少流式更新时的全局重渲染。
* **最值得 Qling 借鉴的 3 个设计**：
  1. **严格类型化的 MessagePart 渲染模型**：将 AI 回复、任务计划/推理、工具调用、审批请求、异常恢复与最终交付物清晰区分；
  2. **统一 Runtime Adapter 边界**：前端组件只面向标准化桌面客户端接口，可无缝在 Electron IPC 与 Vitest 自动化测试间切换；
  3. **局部更新的 Composer 与流式状态分离**：输入框草稿变更不触发整条长对话列表重渲染。
* **兼容性、复杂度与取舍**：MIT 兼容；Qling 使用 React 19 + 轻量自有状态层即可直接实现这套原语模型，无需引入外部 `@assistant-ui/store` 额外抽象包。

### 2.3 NexoAgent (`nexo-agent`)
* **README 宣称 vs 源码验证**：
  - 宣称：本地优先 Electron + React + TypeScript 多会话桌面 AI Agent。
  - 源码证实：`electron/main.ts`（已实读）配置单实例锁（`app.requestSingleInstanceLock()`）、Windows `app.setAppUserModelId()`、主进程安全凭据隔离（`sanitizeSettingsForClient` 永不向渲染进程回传明文 `apiKey`，只下发 `hasApiKey`）以及按主题动态切换窗口背景色；`electron/preload.ts`（已实读 91 行）严格通过 `contextBridge.exposeInMainWorld` 暴露白名单 API，且所有流式事件订阅（`subscribeStream` / `subscribeLogs`）均按 `requestId` 隔离并返回显式取消订阅闭包，杜绝会话切换串线和监听器泄漏。
* **最值得 Qling 借鉴的 3 个设计**：
  1. **强类型 `contextBridge` 白名单 + 显式反订阅闭包**；
  2. **凭据脱敏原则（`hasApiKey` 代替明文回传，只写不读）**；
  3. **主题模式同步到原生窗口背景与边框色**。
* **兼容性、复杂度与取舍**：Apache-2.0 兼容；其内嵌 Express + Ant Design 5 + LangChain 依赖过于冗重且与 Qling 原生 TS 内核冲突，**不引入 AntD/Express/LangChain**。

### 2.4 Desktop Assistant (`neuronection/desktop-assistant`)
* **README 宣称 vs 源码验证**：
  - 宣称：支持快捷唤起、实时执行检查器、高风险授权与严格 Electron IPC 安全的桌面助手。
  - 源码证实：`src/main/main.ts`（已实读 205 行）展现出极高的 Electron 安全与测试工程纪律：
    - 内置 `--smoke` 自检模式：启动后校验初始化、Provider 目录、Preload 桥接与渲染页面并输出 `SMOKE_OK` 后自动退出 `0`，可用于 CI 自动化验证真实桌面端启动；
    - 内置 `--demo` 隔离状态目录模式，避免测试污染用户真实数据；
    - 强制锁定 `setWindowOpenHandler`（拦截新窗口并仅对 `http(s)` 调用 `shell.openExternal`）、`will-navigate`（禁止跳转外部站点）及 `session.setPermissionRequestHandler` 权限白名单。
* **最值得 Qling 借鉴的 3 个设计**：
  1. **`--smoke` 真实 Electron 启动自检 + 隔离 `--state-dir` 测试机制**；
  2. **完整 `web-contents-created` 安全加固（`will-navigate` + `setWindowOpenHandler` + 权限拒绝策略）**；
  3. **高风险工具显式授权闭环与主/快捷双窗口协同**。
* **兼容性、复杂度与取舍**：Apache-2.0 兼容；不引入其 Prisma/libSQL ORM 层（Qling 已有 `better-sqlite3` 与原子 JSON 持久化）。

### 2.5 asyncat (`asyncat-oss`)
* **README 宣称 vs 源码验证**：
  - 宣称：本地优先桌面 Agent 工作台，支持托盘、快捷提问窗、后台任务与多工具协同。
  - 源码证实：`electron/main.js`（已实读 120 行）与 `electron/` 目录证实其核心架构为 **Electron 主进程 + 独立 Node 后端子进程（`backend.js` 启动 `den`）+ React 前端（`neko`）+ Quick Ask 独立快捷窗（`quick.js`）+ 系统托盘（`tray.js`）+ 原生文件操作主机（`files-host.js` / `folder-open.js`）**；关闭主窗可保持托盘驻留，第二实例唤醒自动聚焦已有窗口。
* **最值得 Qling 借鉴的 3 个设计**：
  1. **Electron 主进程 + 独立 Node 后端子进程解耦**：完美规避 `better-sqlite3` / `@ast-grep/napi` 的 Electron ABI 冲突，且无需开放本地 HTTP 端口（升级为私有 Stdio JSON-RPC 更安全）；
  2. **主工作台 + 快捷唤起窗（Quick Ask）+ 系统托盘三位一体桌面体验**；
  3. **原生 OS 集成能力（文件夹选择、资源管理器定位 `showItemInFolder`、文件导出保存）**。
* **兼容性、复杂度与取舍**：MIT 兼容；不引入其 `pet.js` 桌宠与重型 `browserHost.js` CDP 停泊层（Qling 已有独立的 `browser_act` 与 `computer_use`）。

---

## 3. 最终技术选型决策（针对 Codex / Claude Desktop 桌面体验）

| 架构层面 | 选型方案 | 复杂度 / 收益 | 理由 |
| :--- | :--- | :---: | :--- |
| **桌面外壳** | **Electron 40（本机已缓存 `40.9.3`）+ Windows 11 `titleBarStyle: 'hidden'` + `titleBarOverlay`** | 中 / 极高 | 真正满足用户要求的 Codex / Claude 风格原生 Windows 桌面软件，无浏览器地址栏与标签页违和感 |
| **前后端通信** | **Electron Main <-> `node dist/desktop/host.js`（私有 Stdio NDJSON JSON-RPC 2.0）<-> Preload `contextBridge`** | 中 / 极高 | 0 端口冲突、0 跨站攻击面、100% 兼容系统 Node 22 的 `better-sqlite3` 与 `@ast-grep/napi`，不破坏任何 CLI/TUI 测试 |
| **前端框架与设计系统** | **React 19 + TypeScript + Vite 6 + 自研零冗余 CSS Design Tokens（Dark Obsidian / Light Alabaster）** | 低 / 高 | 复用仓库现有 React 19/Vite 6/Vitest 技术栈，不引入 AntD/Tailwind/Monaco 巨型包，视觉克制精致 |
| **Markdown 与代码渲染** | **纯 React AST 渲染器（支持 GFM 表格、代码块复制、本地文件点击定位，0 `dangerouslySetInnerHTML`）** | 低 / 高 | 从根源杜绝 XSS，支持原生 React 交互组件与极速流式重渲染 |
| **既有 Web Dashboard** | **保留 `src/dashboard-web/` 与 `qling dashboard` 不删除** | 极低 / 高 | 遵守零破坏约束，保持全部既有 21 项 dashboard 单测与 Playwright E2E 持续绿灯 |
