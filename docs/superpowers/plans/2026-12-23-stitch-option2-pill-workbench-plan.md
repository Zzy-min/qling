# Wave 6 — Stitch 迭代方案 2 实现与验证计划

1. **设计令牌**：重写 `desktop/src/styles/tokens.css`，落地 Stitch `DESIGN.md` 浅色优先暖纸白与深色石板灰令牌。
2. **状态与治理收口**：更新 `desktop/src/state/useDesktopWorkbench.ts`（默认浅色主题、统一 `governancePosture` & `toggleKillSwitch`、移除 `sidebarWidth`、调整右侧工件舞台默认宽度为 42%）。
3. **顶栏胶囊与浮层组件**：
   - 新增 `desktop/src/components/ThreadSwitcherPopover.tsx`（100% 保留项目分组、置顶/分叉/删除、搜索、切换工作区、Worktree 管理）。
   - 重构 `desktop/src/components/TitleBar.tsx` 为 Stitch 方案 2 顶栏（线程胶囊 + `+` + 模式导航胶囊 + 右侧工具与常驻 `紧急停止`）。
   - 删除 `Sidebar.tsx`、`codex-sidebar.css`、`Sidebar.test.tsx`。
4. **壳层瘦身接线**：精简 `desktop/src/App.tsx`，移除左侧栏与左拖拽条，直连 `wb.governancePosture` 与 `wb.toggleKillSwitch`。
5. **CSS 大瘦身与换肤**：清理 `desktop/src/styles/app.css` 废弃 `.sidebar*` 与重复段，重写顶栏胶囊与浮层样式，协调 `codex-inspector.css` 令牌。
6. **测试与永久不变量**：更新 `Frontend11.test.tsx`，新增 `PillWorkbench.test.tsx`（含无旧侧栏、主题令牌、CSS 总行数 `< 4700` 防膨胀不变量）。
7. **构建与单测**：执行 `npm run desktop:build`、`node scripts/dep-layers.mjs --strict --strict-cycles`、`npm run desktop:test` 与死代码扫描。
8. **真机渲染视觉验证**：通过 Playwright 截取 1440×900 浅色/浮层/深色/MCP 设置与 960×720 窄屏响应式截图，逐张目检确认底部 Composer 完整可见、无文字溢出或按钮折行。
9. **提交推送**：显式 `git add`、`git commit`、`git push origin main`。
