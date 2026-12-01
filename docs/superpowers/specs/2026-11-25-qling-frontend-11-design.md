# Qling Frontend 11.0 — Production-Grade Agent Workspace Specification

- **日期**：2026-11-25
- **目标仓库**：`D:\Projects\Active\AI\qling`（`desktop/` Electron 40.9.3 + React 19 + Vite，`src/desktop/` Node Stdio JSON-RPC 2.0 Host）
- **基线快照**：`qling-11-before-dark.png`（Electron 40.9.3 Windows 11 实机截屏，`coldStartToInteractiveMs: 1896ms`，`hostReadyMs: 1176ms`，`bootstrapRpcMs: 210ms`，主进程 RSS `139 MB`，Heap `7 MB`，`consoleErrors: 0`）。

---

## 1. 现有前端审计与 Before 基线问题清单

通过全量源码审查与 Windows 11 实机运行截屏（`qling-11-before-dark.png`），确认以下真实高优先级问题：

| 编号 | 级别 | 位置 | 真实问题与根因 |
|---|---|---|---|
| **FE-01** | **P0** | `desktop/src/components/ApprovalCard.tsx` | 高风险工具授权卡片将“批准本次执行”设为高饱和主按钮（`btn-primary`），且缺少“操作对象 / 影响范围 / 可逆性”结构化提示，易诱导误确认。 |
| **FE-02** | **P0** | `desktop/src/components/InspectorPane.tsx` & `src/desktop/session-supervisor.ts` | 会话处于 `paused` / 重启中断态时，历史时间线节点仍显示闪烁的蓝色 `正在执行`，且暴露原始内部事件名 `attempt_started`；中断提示横幅无可执行恢复入口。 |
| **FE-03** | **P1** | `desktop/src/components/Composer.tsx` & `desktop/src/styles/app.css` | 底部输入栏工具条在标准三栏宽度下发生换行，导致 Token 进度条与主发送按钮（`↑`）被挤到第二行左侧，主 CTA 严重错位；缺少文件拖放与按会话隔离的草稿持久化。 |
| **FE-04** | **P1** | `desktop/src/components/ChatWorkbench.tsx` | 单轮包含大量工具调用（9+ 步）时在对话流中纵向刷屏淹没结论；缺少智能“回到底部”悬浮按钮、缺少流式渲染单条消息 `React.memo` 隔离。 |
| **FE-05** | **P2** | `desktop/src/styles/tokens.css` & `desktop/src/state/useDesktopWorkbench.ts` | 仅支持 `dark`/`light`，未支持跟随 Windows 系统主题（`system`）；缺少完整的间距、圆角、层级（z-index）、密度（`compact`/`comfortable`）Token 与非纯色状态语义标识。 |
| **FE-06** | **P3** | `desktop/src/components/MissionCenter.tsx` & `FilesWorkspace.tsx` | Mission 日志逐条裸吐 `JSON.stringify(ev.data)` 且无搜索筛选；长文档预览缺少文档内搜索、Markdown 章节目录跳转与 Diff 变更摘要头。 |
| **FE-07** | **P4** | `desktop/src/components/CommandPalette.tsx` & `desktop/src/App.tsx` | 命令面板缺少焦点陷阱（Focus Trap）、关闭后焦点回退及 `listbox`/`option` 无障碍语义；缺少窄窗口响应式面板防挤压与底部工作台状态栏。 |

---

## 2. 成熟产品与开源项目对标结论

- **Cline (`cline/cline`, Apache-2.0)**：单步工具卡片支持折叠摘要与展开明细，高风险命令强制人工审批门禁与明确风险分层，时间线与检查点联动。
- **OpenHands (`All-Hands-AI/OpenHands`, MIT)**：严格的“Runtime 拥有权威状态、Frontend 仅消费结构化事件流”单向架构，主工作区与实时执行观察区解耦。
- **Continue (`continuedev/continue`, Apache-2.0)**：单条消息级 `React.memo` 隔离与流式增量更新，防止每个 Token 触发整棵历史消息树重绘。
- **VS Code / Cursor / Claude Desktop（公开交互范式）**：三栏可调工作台 + 窄屏自动收折；多步连续工具调用折叠为“执行步骤组”；长文档带目录大纲与内联搜索；底部轻量状态栏承载连接健康度、工作区分支与快捷键入口。

---

## 3. 信息架构与设计系统规范

1. **三层工作台 + 响应式自适配**：
   - **Left Navigation**：新建会话 + 主工作区切换（对话 / Mission / 文件与成果 / 授权与审计 / 设置）+ 会话搜索与状态列表。
   - **Main Workspace**：对话流（区分用户指令、步骤组、工具卡片、高风险授权卡、恢复横幅、Agent 最终回答）、Mission 中心、文件与长文档工作区、授权审计中心、系统设置。
   - **Right Context / Inspector**：L1 概览 / L2 结构化时间线 / L3 脱敏技术诊断 + 只读回放 + 授权 + Git Diff + 上下文窗口。
   - **Bottom Status Bar**：单行 24px 轻量状态条，展示 Host 连接态、工作区路径/分支、权限模式、界面密度与 `Ctrl+K` 提示。
2. **Design Tokens（Warm Obsidian Dark / Warm Alabaster Light / System Auto）**：
   - 完整定义 `--space-*`、`--z-*`、`--density-pad`、`--text-xs..xl`、语义色与高对比度 WCAG 2.2 AA 文本层级，并在状态徽章中以图标/前缀字符 + 文字双重表达，不依赖纯色区分。
3. **诚实能力边界**：
   - Computer Use 实时画面流在当前 `DesktopSessionSupervisor` JSON-RPC 协议中尚未提供独立桌面视频/截图推流通道，故不伪造假实时画面工作区；待后端暴露真实 `computerUse.*` RPC 后再接入对应视图。
