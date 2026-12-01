# Qling GUI 4.0 架构决策记录（ADR）与 GitHub 源码交叉验证

> 日期：2026-11-19 · 全部候选仓库均经 `git ls-remote` 与 `raw.githubusercontent.com` 实地核验 Commit SHA 与许可证。

## 1. GitHub 源码级基准矩阵（含前批 + 本批共 11 个仓库）

| 项目 | Commit SHA（实测） | 许可证 | 已核验源码入口 | 核心借鉴模式 |
| :--- | :--- | :---: | :--- | :--- |
| **OpenHands** | `e1b8b60f2508` | `MIT` | `package.json`, `bin/agent-canvas.mjs`, `src/routes.ts` | 分域工作台路由、本地 Server + 静态前端解耦 |
| **assistant-ui** | `e7917fc686d3` | `MIT` | `packages/react/src/index.ts` | MessagePart 部件化（回复/工具调用/状态分离） |
| **Cline** | `eff43e19b267` | `Apache-2.0` | `LICENSE`（VS Code Webview + Extension Host） | 工具审批内嵌流与任务步骤检查点 |
| **Roo Code** | `b867ec914575` | `Apache-2.0` | `LICENSE`, `webview-ui/package.json` | 多模式（Agent/Plan/Auto）与严格类型检查门禁 |
| **Continue** | `5522c6f44ca0` | `Apache-2.0` | `LICENSE`, `gui/package.json` | 上下文引用与轻量 Vite React GUI |
| **Goose (Block)** | `e19678113105` | `Apache-2.0` | `LICENSE`, `ui/desktop/package.json` (`goose-app` v1.60.0) | Electron 原生桌面外壳 + 独立后端进程通信 |
| **LibreChat** | `d4e85d2205c7` | `MIT` | `LICENSE`, `client/package.json` (`@librechat/frontend` v0.8.9) | 多提供商预设与脱敏配置管理 |
| **Open WebUI** | `0666e59d26a4` | `Open WebUI License` | `LICENSE`, `package.json` (v0.13.4) | 仅作交互参考（非 MIT/Apache，禁止复制代码） |
| **NexoAgent** | `b3ca6056d3b7` | `Apache-2.0` | `electron/main.ts`, `electron/preload.ts`, `src/App.tsx` | 强类型 Preload 桥接、双主题 CSS 变量 |
| **Desktop Assistant** | `dd97e625f48b` | `Apache-2.0` | `package.json`, `src/main/main.ts` | `--smoke` 实机启动探针、沙箱/权限契约校验 |
| **asyncat** | `ddcaa25cbf6a` | `MIT` | `package.json`, `electron/main.js`, `electron/browserHost.js` | 本地优先主进程托管后端、快捷窗口与托盘协同 |

---

## 2. 关键架构决策记录（ADR）

### ADR-001：Electron 主进程 + 独立 Node Stdio JSON-RPC 宿主（而非在 Electron 内直接运行 AgentLoop）
* **背景**：AgentLoop 依赖 `better-sqlite3` 原生 ABI、文件系统工具与模型密钥；直接在 Electron 主进程或 Renderer 运行易引发 ABI 冲突与凭据泄露。
* **来源交叉验证**：Goose (`ui/desktop`)、asyncat (`electron/main.js` 托管 `den`)、Desktop Assistant (`preload` 沙箱)。
* **决策**：Electron 主进程仅负责窗口、托盘、快捷键与 `preload.cjs` 白名单 IPC，通过独立子进程启动 `dist/desktop/host.js`（stdio JSON-RPC 2.0）。
* **迁移与回滚**：与现有 CLI/TUI/Dashboard 完全平行，删除 `desktop/` 与 `src/desktop/` 即可无损回滚。
* **验证标准**：`node dist/index.js desktop --smoke` 确认 `hasBridge=true`、`hasNodeLeak=false`、`consoleErrors=[]`。

### ADR-002：快照门控 + 单调序列游标同步（`DesktopEventSync`）+ 显式 9 态状态机
* **背景**：流式工具调用高频推送易在重连、切会话或取消/完成并发时产生乱序、重复与脏状态。
* **来源交叉验证**：assistant-ui（状态订阅分离）+ NexoAgent（按请求/会话隔离流订阅）。
* **决策**：采用 `DesktopEventSync`（`schemaVersion=1` + `hostId` + `sequence` 缓冲重放，不做侵入式全量 Event Sourcing），配合 `src/desktop/state-machine.ts` 显式 9 态合法转换表。
* **验证标准**：`desktop-event-sync.test.ts`（10 项）+ `desktop-fault-injection.test.mjs` 全部通过。

### ADR-003：3 层渐进式执行检查器（L1 概览 / L2 时间线与只读回放 / L3 技术诊断与脱敏导出）
* **背景**：直接铺开底层事件日志会淹没普通用户，而完全隐藏日志又无法排查 Agent 故障。
* **来源交叉验证**：OpenHands（步骤概览 + 轨迹展开）+ Desktop Assistant（实时检查器 + 审计诊断）。
* **决策**：在 `InspectorPane.tsx` 提供 L1/L2/L3 切换与只读回放滑步器（严格基于已落盘/内存轨迹，绝不重跑工具），并在导出诊断 JSON 前强制执行正则+键名递归脱敏。
* **验证标准**：`InspectorReplay.test.tsx` 验证 L1/L2/L3 切换、只读回放步进与 `sk-` 密钥脱敏。
