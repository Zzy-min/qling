# Wave 6 — Stitch 迭代方案 2（无常驻侧栏 · 顶栏胶囊切换 + 宽屏双舞台）规格说明

## 1. 目标与边界
- **视觉基准**：严格落地 Stitch `DESIGN.md`（极简克制派、浅色优先暖纸白 `#FBF9F6` + 深梅墨黑 `#32102F` + 陶土红风险门 `#AC3400` + 森林绿验证色 `#2E6F40` + 猩红急停 `#BA1A1A`，配套精致深色模式 `#131412`）。
- **架构革新**：彻底删除永久固定左侧栏（`Sidebar.tsx` + `codex-sidebar.css`），升级为：
  - **顶栏左侧**：品牌方印 `轻` + **线程切换胶囊**（`<repo> · <title> ▾`，点击展开项目分组与 Worktree 浮层）+ 圆形 `+` 新任务按钮。
  - **顶栏居中**：极简胶囊模式导航（`对话` / `自动任务` / `文件` / `授权与审计` / `MCP & 设置`），有待审批任务时 `授权与审计` 自动转为陶土红高亮并显示数量。
  - **顶栏右侧**：`Ctrl+K` / `⌘K` 命令面板、主题切换、`ZH/EN` 语言切换、内嵌浏览器开关、右侧工件舞台开关、常驻单行 `紧急停止` 按钮。
  - **宽屏双舞台**：居中对话流（含悬浮底部 Composer，始终在视口内可见且零裁剪）+ 按需展开右侧工件舞台（默认 42% 宽，形成 58%/42% 双舞台）。
- **零功能删减**：项目分组、置顶/分叉/删除线程、切换工作区、仓外 Worktree 增删、自动任务、文件工作区、授权审计与急停、MCP/Skills/模型/记忆/诊断设置、桌面控制、内嵌浏览器、命令面板、新手引导全部 100% 保留。

## 2. 前后端统一与状态瘦身
- 将原散落在 `App.tsx` 的 `governancePosture` 与 `toggleKillSwitch` 收口至 `useDesktopWorkbench.ts` 单一状态源，启动与进入授权页时自动同步，并在顶栏急停按钮与治理面板间实时联动。
- 移除永久侧栏宽度拖拽状态（`sidebarWidth` / `updateSidebarWidth` / `draggingPane === "left"`），默认主题切为 `light`。
- `ThreadSwitcherPopover` 仅在打开时渲染，支持 `Escape`、点击外部、选定会话自动收起。

## 3. 瘦身目标与永久不变量
- 删除 `desktop/src/components/Sidebar.tsx`（698 行）与 `desktop/src/styles/codex-sidebar.css`（682 行）。
- 清理 `desktop/src/styles/app.css` 中全部废弃 `.sidebar*` 与重复覆盖样式，确保 `desktop/src/styles/*.css` 总行数严格 `< 4700`（原 5,729 行，净减 > 1,000 行）。
- 在 `PillWorkbench.test.tsx` 中固化永久架构与防膨胀不变量。
