# Qling Frontend 11.0 — Production-Grade Agent Workspace 验收报告

- **交付日期**：2026-11-25
- **仓库与技术栈**：`D:\Projects\Active\AI\qling`（`desktop/` Electron `40.9.3` + React 19 + TypeScript + Vite `6.4.1`；`src/desktop/` Node Stdio NDJSON JSON-RPC 2.0 Host）
- **规格与计划**：
  - `docs/superpowers/specs/2026-11-25-qling-frontend-11-design.md`
  - `docs/superpowers/plans/2026-11-25-qling-frontend-11-plan.md`

---

## 1. Before → After 实机性能与视觉基线对照（Windows 11 / Electron 40.9.3）

| 指标 | Before 基线 | After 验收实测 | 变化与结论 |
|---|---|---|---|
| **冷启动至可交互 (`coldStartToInteractiveMs`)** | `1896 ms` | **`1887 ms`** | 零退化（略快 9ms） |
| **Desktop Host 就绪 (`hostReadyMs`)** | `1176 ms` | **`1143 ms`** | 更快 33ms |
| **`app.bootstrap` RPC 往返耗时** | `210 ms` | **`186 ms`** | 更快 24ms |
| **Electron 主进程内存占用 (RSS)** | `139 MB` | **`117 MB`** | **下降 22 MB** |
| **Electron 主进程堆内存 (`heapUsed`)** | `7 MB` | **`7 MB`** | 稳定轻量 |
| **Renderer 控制台错误 (`consoleErrors`)** | `0` | **`0`** | 零报错 |
| **Renderer Node 沙箱隔离 (`hasNodeLeak`)** | `false` | **`false`** | `contextIsolation: true` / `sandbox: true` |
| **Vite 生产构建耗时与产物体积** | `641 ms` | **`688 ms`**（CSS `6.27 kB` gz / Main JS `31.79 kB` gz） | 轻量无冗余依赖 |

### 实机视觉对比（`qling-11-before-dark.png` → `qling-11-after-dark.png`）
1. **对话流工具刷屏消除**：14 步连续已完成的 `patch`/`write`/`bash` 调用自动归并为单行可展开步骤组（`已完成 14 步工具执行 · patch ×4 · write ×4 · bash ×6`），Agent 回答正文与代码块直接呈现于首屏，失败/运行中/待授权卡片保持顶层常显。
2. **Composer 主 CTA 对齐修复**：底部输入栏严格保持单行水平布局，模型选择器优雅截断，高上下文占用（`100%`）自动切换红色警示条，主发送按钮（`↑`）稳定锚定右侧。
3. **时间线权威状态纠偏**：会话处于非运行态时，历史遗留 `running`/`queued` 节点不再闪烁蓝色“正在执行”，诚实呈现为 `! 已中断`；内部事件名 `attempt_started` 映射为“开始尝试执行”；状态徽章全部附带 WCAG 非纯色符号（`✓`、`✕`、`!`、`●`）。
4. **中断横幅与底部状态栏**：重启中断横幅提供“填充继续指令”与“知道了”即时动作；新增 24px 底部状态栏展示宿主连接态、执行模式、权限策略、密度切换与 `Ctrl+K` 命令面板入口。

---

## 2. 本次修改文件清单

1. `desktop/src/styles/tokens.css`：补全 Spacing / Z-Index / Density Tokens 及 `compact`/`comfortable` 密度变量。
2. `desktop/src/styles/app.css`：修复 Composer 工具条换行错位、新增步骤组 / 高风险授权 / 数学公式 / 文档检索大纲 / 悬浮回底 / 底部状态栏样式。
3. `desktop/src/lib/format.ts`：新增 `symbol` 非纯色状态标识、`humanizeTimelineTitle` 与 `resolveEffectiveTimelineStatus`。
4. `desktop/src/lib/markdown.tsx`：新增块级（`$$...$$`）与行内（`$...$`）数学表达式安全渲染。
5. `desktop/src/state/useDesktopWorkbench.ts`：新增 `ThemeMode = "system" | "dark" | "light"` 实时响应系统主题、界面密度持久化、按会话隔离的草稿持久化与中断横幅确认动作。
6. `desktop/src/components/ApprovalCard.tsx`：高风险操作增加影响范围/目标摘要并取消误导性主色确认按钮。
7. `desktop/src/components/ChatWorkbench.tsx`：新增 `ToolCallStack` 步骤组折叠、滚动锁定与“回到底部”悬浮按钮、可操作中断横幅。
8. `desktop/src/components/Composer.tsx`：单行防换行工具栏、高上下文占用警示色（≥85%/≥95%）、文件拖拽区域反馈。
9. `desktop/src/components/InspectorPane.tsx`：接入权威有效状态映射、非纯色符号与人类可读时间线标题。
10. `desktop/src/components/MissionCenter.tsx`：新增 Mission 名称/ID 搜索与结构化可展开事件明细。
11. `desktop/src/components/FilesWorkspace.tsx`：新增文内关键词检索命中计数与 Markdown 章节目录大纲（ToC）。
12. `desktop/src/components/CommandPalette.tsx`：补全 WCAG 2.2 AA 焦点陷阱、关闭后焦点回退、`listbox`/`option`/`aria-activedescendant` 及密度切换命令。
13. `desktop/src/components/TitleBar.tsx`、`desktop/src/components/SettingsCenter.tsx`、`desktop/src/App.tsx`：集成系统主题、密度控制与底部状态栏。
14. `desktop/src/components/Frontend11.test.tsx`：新增 Frontend 11.0 专项组件与无障碍测试。

---

## 3. 自动化测试与门禁结果

| 门禁 / 测试套件 | 结果 | 详情 |
|---|---|---|
| `npm --prefix desktop run typecheck` | **PASS** | `tsc --noEmit` 0 错误 |
| `npm --prefix desktop run test` (Vitest) | **PASS (`23/23`)** | 7 个测试文件全部通过（耗时 `1.83s`） |
| `npm --prefix desktop run build` (Vite) | **PASS** | 51 modules，`688ms` |
| Electron 40.9.3 Windows 11 实机 `--smoke` | **PASS** | `QLING_DESKTOP_SMOKE_OK`，`consoleErrors: []`，`hasNodeLeak: false` |
| Desktop Host & 故障注入 & 安全回归 (`tests/unit/desktop-*.test.mjs` + `qling-10-remediation.test.mjs`) | **PASS (`14/14`)** | 耗时 `2.90s`，0 失败 |
| Computer Use 桌面端实时画面工作区 | **NOT IMPLEMENTED** | 当前 `DesktopSessionSupervisor` JSON-RPC 尚未开放桌面截图/控制流接口，遵循诚实边界不伪造假画面 |

---

## 5. 第二轮深度优化与三态实机视觉验收（Round 2）

1. **Electron 原生文件拖放附件闭环**：在 `desktop/electron/preload.cjs` 通过 `webUtils.getPathForFile` 解析拖拽文件，经由 `qling:dialog:resolve-dropped-files`（受 `requireWorkbenchFrame` + `isSafeLocalRevealPath` UNC 拦截保护并注册至 `pickedAttachments`）直接挂载至 `Composer` 附件栏，不再错误弹出文件选择框。
2. **流式渲染性能隔离**：将 `ChatWorkbench.tsx` 单条消息拆分为 `React.memo(ChatMessageRow)`，确保流式 `chat.delta` 更新仅重绘末尾活跃消息，避免整棵历史消息树级联重渲染。
3. **时间线复合事件全面可读化**：`humanizeTimelineTitle` 完整覆盖 `attempt_completed`（`执行尝试完成`）与 `finish · result_evaluated`（`结束 · 结果已评估`）等复合阶段节点。
4. **长文档行号定位与 Diff 摘要头**：`FilesWorkspace.tsx` 支持渲染视图/带行号源码视图切换（≤2000 行），点击搜索命中项或 Markdown 章节目录项直接平滑滚动并高亮目标行；Diff 视图顶部显示 `+N 新增 / -M 删除` 变更统计头。
5. **窄屏（960px）响应式防挤压与三态实机截图验收**：窗口宽度 `< 1100px` 时自动收折右侧 Inspector 保护主对话阅读宽度与单行 Composer 布局。实机通过 3 组 Electron 40.9.3 `--smoke` 验证（Dark `1380×880` / Light Alabaster `1380×880` / Windows 半屏 `960×880`，`consoleErrors: []`，`hasNodeLeak: false`，Vitest `23/23 PASS`，Host 与安全回归 `14/14 PASS`）。

---

## 4. 剩余风险与后续路线图


1. **独立桌面安装包（`.exe`/`.msi`）**：当前桌面端已完成源码/生产渲染构建与实机 Smoke 验证，后续可在 `desktop/` 引入 `electron-builder` 与签名流水线。
2. **Computer Use 桌面工作区接入**：待后端在 `src/desktop/protocol.ts` 暴露 `computerUse.status` / `computerUse.takeover` / 帧快照 RPC 后，即可直接在现有三栏工作台接入真实可控画面与人工接管确认。
3. **超长列表深度虚拟化**：当前对话流采用按批（60 条）加载 + 步骤组折叠、时间线采用 120 条分页，已覆盖日常数百轮会话；若单会话超过数千条独立消息，可在后续引入窗口化虚拟滚动。
