# Qling Frontend 11.0 — Implementation & Verification Plan

## 执行顺序（严格遵循 P0 → P5）

1. **P0 — 安全、状态准确性与高风险授权修复**
   - `desktop/src/components/ApprovalCard.tsx`：按 `riskLevel` 区分高风险操作警告，展示目标对象/影响提示，高风险动作取消误导性主色默认确认按钮。
   - `desktop/src/lib/format.ts` & `desktop/src/components/InspectorPane.tsx`：修正历史时间线状态语义（会话非运行态时将遗留 `running`/`queued` 节点诚实渲染为“已中断/历史记录”而非闪烁“正在执行”），映射 `attempt_started` 等内部事件名为人类可读中文标签。
   - `desktop/src/components/ChatWorkbench.tsx`：为中断任务横幅提供明确的“继续任务 / 忽略提示”操作入口。

2. **P1 — 核心交互、Composer 与流式渲染优化**
   - `desktop/src/components/Composer.tsx` & `desktop/src/styles/app.css`：修复工具条换行导致主发送按钮错位的问题，保证发送/中止主 CTA 始终固定于右侧；增加高上下文占用警示色（≥85% 琥珀色 / ≥95% 红色）；支持按会话隔离草稿（`draftBySession`）；支持本地文件拖拽提示与安全附件接入。
   - `desktop/src/components/ChatWorkbench.tsx`：将单轮连续 `>= 4` 个已完成的工具调用自动折叠为可展开的 **工具执行步骤组（ToolCallGroup）**，始终突出显示 `running` / `awaiting_approval` / `failed` 卡片；用 `React.memo` 隔离单条历史消息渲染；增加向上滚动锁定与“回到底部”悬浮按钮。
   - `desktop/src/lib/markdown.tsx`：支持块级/行内数学公式优雅排版（`$$...$$` / `$...$`），优化代码块头部与长内容稳定性。

3. **P2 — 统一设计系统与系统主题**
   - `desktop/src/styles/tokens.css` & `desktop/src/state/useDesktopWorkbench.ts`：引入完整 Spacing / Z-Index / Density Tokens；支持 `theme: "system" | "dark" | "light"` 实时监听 `prefers-color-scheme` 并同步 Windows 11 `titleBarOverlay`；支持界面密度切换（`comfortable` / `compact`）。

4. **P3 — Mission 工作台与长文档工作区升级**
   - `desktop/src/components/MissionCenter.tsx`：新增搜索过滤，将事件日志升级为结构化人类可读摘要 + 可折叠 JSON 明细，明确区分权威状态与阶段。
   - `desktop/src/components/FilesWorkspace.tsx`：新增文档内关键词搜索、Markdown 章节目录大纲（ToC 跳转）与 Diff 变更行数统计头。

5. **P4 — 性能、无障碍与 Windows 桌面体验**
   - `desktop/src/components/CommandPalette.tsx`：实现 WCAG 2.2 AA 焦点陷阱、关闭后焦点恢复、`role="listbox"` / `aria-activedescendant` 与键盘快捷键切换主题/密度。
   - `desktop/src/App.tsx`：新增 24px 底部状态栏（Host 连接状态、工作区、模式、快捷键），窄窗口（`< 1080px`）自动避免三栏互相挤压。

6. **P5 — 自动化测试、视觉回归对比与 Windows 生产构建验收**
   - 新增/更新 `desktop/src/**/*.test.tsx` 与 `tests/unit/` 覆盖上述所有修复与交互。
   - 执行 `npm --prefix desktop run typecheck`、`npm --prefix desktop run test`、`npm --prefix desktop run build`、Windows 11 实机 Electron 40.9.3 `--smoke` 并采集 **After (Dark & Light)** 截图对比 Before 基线。
