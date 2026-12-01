# Qling 工程事实基线报告（GUI 4.0）

> 日期：2026-11-19 · 仓库：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`）

## 1. 本地项目全量事实索引
* **双端形态**：
  1. **原生 Windows 11 桌面端（Electron 40.9.3 + React 19 + TypeScript）**：`desktop/electron/main.cjs`、`desktop/electron/preload.cjs`、`desktop/src/*`；后端独立 Stdio JSON-RPC 宿主 `src/desktop/*`；快捷入口 `qling desktop`、`npm run desktop`、`scripts/launch-qling-desktop.cmd`。
  2. **CLI / Fullscreen TUI + 本地 Web Dashboard**：`src/tui/fullscreen.ts`、`src/dashboard-server.ts`、`src/dashboard-web/*`。
* **REA 边界声明**：按本机 REA Skill（`SKILL.md` 第 3 / 11–15 行）规定，完整源码仓库跳过二进制逆向，采用源码静态分析、`npm run dep:layers` 依赖图、Vitest/Node 测试及 Electron `--smoke` 实机探针完成等效深度审查。

## 2. 五大工程模型
1. **架构依赖模型（`npm run dep:layers` 实测）**：共 356 个 `src/` 文件，8 个分层，`forbidden reverse edges = 0`。桌面宿主位于 `src/desktop/`，通过 `DesktopSessionSupervisor` 复用 `AgentLoop`、`MissionManager`、`SessionRegistry` 与 `PermissionMatrix`，不绕过核心执行与安全边界。
2. **功能能力模型**：后端的流式对话、工具调用、人工授权审批、Mission 管理、工作区文件树与真实 `git diff`、中断恢复、模型/环境脱敏设置已全部接入桌面端，并补充了 3 层执行检查器（L1 概览 / L2 时间线与只读回放 / L3 技术诊断与脱敏导出）。
3. **状态一致性模型**：`DesktopEventSync`（`desktop/src/lib/desktop-event-sync.ts`）通过 `schemaVersion=1` + `hostId` + 单调 `sequence` 游标实现快照门控、乱序缓冲（最大 512 帧）、重复丢弃、断线重同步与代际隔离；`src/desktop/state-machine.ts` 显式约束 9 态合法转换。
4. **故障传播模型**：模型超时/工具异常经 `session.error` 与 `runStatus="failed"` 传播且不破坏会话；Host 断连触发 `host.disconnected` 与 `DesktopEventSync.disconnect()`；高风险凭据经 `env-settings.ts` 与 `sanitizeDiagnosticPayload()` 双向脱敏。
5. **交互复杂度模型**：采用 Codex/Claude 风格三栏工作台（左栏会话/导航 + 中栏流式对话/工具卡片/审批卡片 + 右栏 3 层检查器）+ `Ctrl+K` 命令面板 + `Ctrl+Alt+Q` Quick Ask 浮窗，核心任务 1–2 步可达。
