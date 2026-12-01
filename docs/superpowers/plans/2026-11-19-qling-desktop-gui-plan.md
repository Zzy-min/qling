# Qling Desktop GUI 升级分阶段实施计划

> 对应规范：[2026-11-19-qling-desktop-gui-design-and-events.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-11-19-qling-desktop-gui-design-and-events.md)  
> 约束：保留全部现有 CLI/TUI/Web Dashboard 功能与测试，阶段间强制执行类型检查与真实自动化验证。

---

## P0：后端 Desktop Host 与真实能力集成（`src/desktop/`）
1. 在 `scripts/dep-layers.mjs` 中将 `desktop/` 注册至 `adapters` 层，确保零反向依赖。
2. 实现 `src/desktop/protocol.ts`：定义全部 RPC 方法、参数、返回值、推送事件及 9 态时间线模型。
3. 实现 `src/desktop/channel.ts`：`DesktopChannel` 挂载至 `AgentLoop.setChannel()`，打通 `ApprovalGate.requestApproval` 真实挂起与审计日志。
4. 实现 `src/desktop/workspace-service.ts`：工作区沙箱文件树、安全文件预览（阻断目录穿越与 `.env`/凭据文件）、实时 `git status` + `git diff`、Artifact 扫描。
5. 实现 `src/desktop/env-settings.ts`：读取脱敏配置与 `~/.qling/.env` 安全原子写入（密钥永不回传）。
6. 实现 `src/desktop/session-supervisor.ts`：多会话隔离管理、完整订阅 `AgentLoop` 流式/思考/工具/执行事件/恢复事件、自动持久化会话、集成 Mission / MCP / Skills / Permissions / Memory / Doctor。
7. 实现 `src/desktop/host.ts`：私有 Stdio NDJSON JSON-RPC 2.0 入口（stdout 仅输出协议帧，console.log 重定向至 stderr；支持 `--workspace` 与 `--state-dir`）。
8. **P0 验证**：`npm run build` + `node scripts/dep-layers.mjs --strict` + 新增 `tests/unit/desktop-host.test.mjs` 与 `tests/unit/desktop-workspace.test.mjs` 验证审批闭环、多会话不串线、目录穿越拦截、会话持久化恢复与 Stdio RPC 端到端。

## P1：Electron 40 原生 Windows 11 外壳与核心 Codex/Claude 工作台（`desktop/`）
1. 初始化 `desktop/package.json`（安装已缓存 `electron@40.9.3`，复用 React 19 / Vite 6 / Vitest / RTL / TypeScript）。
2. 实现 `desktop/electron/main.cjs` 与 `desktop/electron/preload.cjs`：
   - 无边框自定义标题栏 + `titleBarOverlay` 主题同步；
   - 单实例锁、窗口位置持久化、多窗口支持、系统托盘、`Ctrl+Alt+Q` Quick Ask 独立浮窗；
   - `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`will-navigate` 与 `setWindowOpenHandler` 加固；
   - 托管 `node dist/desktop/host.js` 子进程与断线自恢复；
   - 内置 `--smoke` 自检模式。
3. 实现 `desktop/src/styles/tokens.css` 与 `desktop/src/styles/app.css`（Dark Obsidian / Light Alabaster 双主题、三栏可调宽/折叠、高 DPI 适配）。
4. 实现 `desktop/src/lib/`：`desktop-client.ts`（统一事件适配层）、`markdown.tsx`（无 XSS 纯 React GFM 渲染器）、`diff.ts`（统一 Diff 解析器）。
5. 实现 `desktop/src/state/useDesktopWorkbench.ts`（按 `sessionId` 严格隔离消息/流/工具/时间线/审批，幂等去重流式文本）。
6. 实现核心工作台组件：`TitleBar`、`Sidebar`、`ChatWorkbench`、`Composer`、`ToolCallCard`、`ApprovalCard`、`InspectorPane`（含 `ExecutionTimeline`、`ApprovalsInspector`、`FilesInspector`、`ContextInspector`）。
7. **P1 验证**：`npm --prefix desktop run typecheck` + `npm --prefix desktop run build` + Electron `--smoke` 启动实测。

## P2：高级工作区（Mission / 文件与 Diff / 设置中心 / Quick Ask / 命令面板）
1. 实现 `MissionCenter.tsx`（真实 Mission 列表、创建新 Mission、事件日志、暂停/恢复/取消/重试、关联会话跳转）。
2. 实现 `FilesWorkspace.tsx`（完整工作区文件树、代码与 Markdown 预览、逐行彩色 `git diff`、Artifact 列表、原生导出保存与资源管理器定位）。
3. 实现 `SettingsCenter.tsx`（模型/Provider 预设与密钥安全保存/连接测试、MCP 管理、Skills 浏览、权限规则与判定解释器、记忆检索、外观/字号/快捷键、Doctor 诊断与存储路径）。
4. 实现 `CommandPalette.tsx`（`Ctrl+K`）与 `QuickAskApp.tsx`（快捷唤起窗发送至主工作台）。
5. 扩展 CLI：`qling desktop` / `qling gui` 入口与根 `package.json` 便捷脚本。

## P3：性能、无障碍与全量 10 大用户场景验收
1. 实现长会话消息/时间线窗口化渲染（Windowed Viewport）与 30ms 流式批次节流，压测 300+ 条消息/事件帧率与内存稳定。
2. 编写完整自动化测试套件（`desktop/src/**/*.test.tsx`）覆盖 10 大核心验收场景、键盘导航、双主题、多会话并发切换不串线、重启恢复、异常恢复与长会话压力测试。
3. 执行全量回归：
   - `npm run desktop:test`（桌面前端组件 + 集成 + 压力测试）
   - `node --test tests/unit/desktop-*.test.mjs`（后端 Desktop Host 单元与 Stdio 端到端测试）
   - `npm run desktop:smoke`（真实 Electron 40 窗口 + 真实 Node Desktop Host 端到端启动与渲染验证 + 实窗视觉截图审查）
   - 既有回归：`npm run build`、`npm run dashboard:test`、`npm run entry:check`、`node scripts/dep-layers.mjs --strict`、`node scripts/validate-packaging.mjs` 及关联单测。
4. 输出最终交付文档、性能报告与真实验收报告。
