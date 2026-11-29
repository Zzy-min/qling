# Qling Desktop 原生桌面端 GUI 全面升级交付与验收报告

> 交付日期：2026-11-19  
> 仓库根目录：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`）  
> 目标平台：Windows 11 x64

---

## 1. 交付物总览（完整对应十项交付要求）

1. **《Qling 现有 GUI 架构审查报告》**：[2026-11-19-qling-gui-architecture-audit.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/reviews/2026-11-19-qling-gui-architecture-audit.md)
2. **《GitHub 成熟 Agent GUI 对比研究报告》**：[2026-11-19-github-agent-gui-comparative-study.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/reviews/2026-11-19-github-agent-gui-comparative-study.md)（实地核验 OpenHands `e1b8b60f`、assistant-ui `e7917fc6`、NexoAgent `b3ca6056`、Desktop Assistant `dd97e625`、asyncat `ddcaa25c`）
3. **《Qling Desktop 设计系统、交互规范与事件映射》**：[2026-11-19-qling-desktop-gui-design-and-events.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-11-19-qling-desktop-gui-design-and-events.md) & [2026-11-19-qling-desktop-gui-plan.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/plans/2026-11-19-qling-desktop-gui-plan.md)
4. **完整可运行的原生桌面端代码（Electron 40.9.3 + React + TypeScript + Stdio JSON-RPC Host）**：
   * **后端桌面宿主（`src/desktop/`）**：
     * [protocol.ts](file:///D:/Projects/Active/AI/qling/src/desktop/protocol.ts)（强类型 RPC / Push 事件协议）
     * [host.ts](file:///D:/Projects/Active/AI/qling/src/desktop/host.ts)（独立 stdio JSON-RPC 宿主，隔离凭据与 Node 能力）
     * [session-supervisor.ts](file:///D:/Projects/Active/AI/qling/src/desktop/session-supervisor.ts)（多会话监管、实时事件推送、审批闭环、中断/恢复与 Mission 管理）
     * [channel.ts](file:///D:/Projects/Active/AI/qling/src/desktop/channel.ts)（工具授权审批通道）
     * [workspace-service.ts](file:///D:/Projects/Active/AI/qling/src/desktop/workspace-service.ts)（安全文件树、路径穿越与敏感文件拦截、真实 `git diff`）
     * [env-settings.ts](file:///D:/Projects/Active/AI/qling/src/desktop/env-settings.ts)（脱敏配置快照与安全持久化，绝不向 Renderer 暴露 API Key 明文）
   * **Electron 主进程与安全 Preload（`desktop/electron/`）**：
     * [main.cjs](file:///D:/Projects/Active/AI/qling/desktop/electron/main.cjs)（Windows 11 无边框标题栏叠加、系统托盘、单实例锁、多窗口、`Ctrl+Alt+Space` Quick Ask 浮窗、Host 进程监管、`--smoke` 与 `--screenshot` 自检）
     * [preload.cjs](file:///D:/Projects/Active/AI/qling/desktop/electron/preload.cjs)（`contextIsolation: true`、`nodeIntegration: false`，仅暴露受控 `window.qlingDesktop` 桥接）
   * **React 原生桌面工作台（`desktop/src/`）**：
     * 主框架与状态：[App.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/App.tsx)、[useDesktopWorkbench.ts](file:///D:/Projects/Active/AI/qling/desktop/src/state/useDesktopWorkbench.ts)、[desktop-event-sync.ts](file:///D:/Projects/Active/AI/qling/desktop/src/lib/desktop-event-sync.ts)
     * 核心工作区组件：[TitleBar.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/TitleBar.tsx)、[Sidebar.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/Sidebar.tsx)、[ChatWorkbench.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/ChatWorkbench.tsx)、[Composer.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/Composer.tsx)、[ToolCallCard.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/ToolCallCard.tsx)、[ApprovalCard.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/ApprovalCard.tsx)、[InspectorPane.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/InspectorPane.tsx)、[MissionCenter.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/MissionCenter.tsx)、[FilesWorkspace.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/FilesWorkspace.tsx)、[ApprovalsView.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/ApprovalsView.tsx)、[SettingsCenter.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/SettingsCenter.tsx)、[CommandPalette.tsx](file:///D:/Projects/Active/AI/qling/desktop/src/components/CommandPalette.tsx)
     * 设计系统 Tokens：[tokens.css](file:///D:/Projects/Active/AI/qling/desktop/src/styles/tokens.css)、[app.css](file:///D:/Projects/Active/AI/qling/desktop/src/styles/app.css)（深色暖黑曜石 / 浅色羊皮纸双主题、三栏自由拖拽调宽、侧栏/检查器折叠、Windows DPI 适配）
   * **CLI 与 Windows 启动入口**：
     * `qling desktop` / `npm run desktop`（[src/index.ts](file:///D:/Projects/Active/AI/qling/src/index.ts)、[src/cli/startup-contract.ts](file:///D:/Projects/Active/AI/qling/src/cli/startup-contract.ts)）
     * [scripts/launch-qling-desktop.cmd](file:///D:/Projects/Active/AI/qling/scripts/launch-qling-desktop.cmd)

---

## 2. 自动化测试与 Windows 实机启动验证结果

| 验证项 | 命令 | 实测结果 |
| :--- | :--- | :--- |
| **Desktop TypeScript 类型检查** | `npm --prefix desktop run typecheck` | **通过（0 错误）** |
| **全量前后端编译** | `npm run desktop:build` | **通过**（`desktop` Vite 产物：`main.js 91.03 kB`、`desktop-client.js 194.79 kB`、`css 27.66 kB`，构建耗时 `618ms`） |
| **桌面宿主单元测试** | `node --test tests/unit/desktop-host.test.mjs` | **5 / 5 通过**（路径穿越/敏感文件拦截、`git diff`、凭据脱敏、多会话隔离与审批闭环、9 态时间线映射、真实 stdio JSON-RPC 宿主） |
| **桌面 React 前端 Vitest** | `npm run desktop:test` | **17 / 17 通过**（`desktop-event-sync` 10 项、`useDesktopWorkbench` 4 项、`Composer` / `MissionCenter` / `InspectorPane` 各 1 项） |
| **架构分层依赖检查** | `npm run dep:layers` | **通过（forbidden reverse edges: 0）** |
| **Electron 真实窗口启动与安全探针** | `node dist/index.js desktop --smoke` | **`QLING_DESKTOP_SMOKE_OK`**（`hasBridge: true`、`hasNodeLeak: false`、`hasComposer: true`、`hasSidebar: true`、`hasTitlebar: true`、`consoleErrors: []`） |
| **核心安全与组件冒烟** | `node scripts/eval-smoke.mjs` | **22 / 22 通过** |

---

## 3. 启动方式（Windows 11）

```powershell
# 方式 1：任意目录通过全局 CLI 启动
qling desktop

# 方式 2：在仓库根目录通过 npm 启动
cd D:\Projects\Active\AI\qling
npm run desktop

# 方式 3：双击或运行 Windows 启动脚本
D:\Projects\Active\AI\qling\scripts\launch-qling-desktop.cmd
```
