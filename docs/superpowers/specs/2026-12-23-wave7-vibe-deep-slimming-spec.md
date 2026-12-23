# Wave 7 — Vibe (`mistral-5-0-flash`) 深度死代码清理、重复收敛与不变量固化规格

## 1. 审计来源与验证原则
- 4 个并行只读 Vibe (`mistral-5-0-flash`, `--thinking high`) 代理 + 确定性 TypeScript AST X 光扫描（`ts-xray-scan.mjs`）。
- 本轮只落地**源码与 `tests/` 交叉核验 100% 确认、零功能损失、零破坏公开 API** 的高确定性瘦身项与 bug 修复。
- 明确排除需要产品决策或安全策略变更的项（如 `isActionBlocked` 拦截语义、`daemon.ts:446` `.env` 信任范围、`knowledge`/`connect` CLI 占位命令、以及 `src/dashboard-web/*.tsx` 使用的 hooks）。

## 2. 本轮落地范围
1. **Agent 核心 4 大文件零引用死代码与死分支清理**（Vibe 1）：
   - `src/session/outcome-evidence.ts`：删除 `EvidenceLedger`、`ResultEvaluator`、`evaluatePreFinalSelfCheck` 及重复的 `else if (successfulTools.length > 0)` 死分支；修复 *失败的写操作清空已有验证证据* bug（仅成功 mutation 清空）。
   - `src/context-compactor.ts`：删除 `verifyCompactionRetention`（含仅它使用的 `CompactionRetentionReport`）、`trimToolResult`、`scanConflicts`、`getCompactionState`；将 6 个内部 helper 去 `export`。
   - `src/agent/run-efficiency.ts`：删除 `isToolAllowed`、`getRecoveryEpisode`、`getActiveDomain`、`getPhase` 及恒等死三元表达式。
   - `src/agent/tool-orchestrator.ts`：修复 `evidenceFingerprint` 对空输出误算 `sha256("")` 为有效证据的 bug；将内部 helper 去 `export`（保持测试引用符号不变）。
2. **CLI / Config / Daemon / TUI 零风险瘦身与 `resolveDaemonPort` 统一**（Vibe 3）：
   - `src/config.ts`：删除冗余别名 `isTrustAllWorkspacesEnv`、去 `export` 内部常量；导出 `DEFAULT_STATE_DIR` 与 `resolveDaemonPort(env)`（修复 `QLING_DAEMON_PORT=abc` 导致 `NaN` 的 bug）；删除重复的 `parseBoolean`/`parseNumber`/`parseStringArray`，复用 `parseEnvValue`。
   - `src/daemon.ts`：复用 `DEFAULT_STATE_DIR` 与 `resolveDaemonPort`；删除零调用 `getInFlightIds()`。
   - `src/cli-main.ts`：复用 `resolveDaemonPort`（同步更新 `src/commands/detach.ts`、`src/session/daemon-session-api.ts`、`src/dashboard-server.ts`、`src/desktop/session-supervisor.ts`）；移除死参数 `timeout`、双归一化死分支、提取 `sourceLabel` 替代 6 处重复拼接；移除未实现的 `--full` 帮助文案。
   - `src/tui/fullscreen.ts`：删除死方法 `buildBody`、`resolveTuiMode` 冗余 `fullscreen` 分支、`appendLinesSafe` 包装与尾部多余空行；统一 `Date.now()` → `this.now()`。
3. **废弃临时脚本清理**：删除无任何引用的临时 PowerShell 脚本 `scripts/check_image.ps1`、`scripts/copy_image.ps1`。
4. **永久不变量测试**：新增 `tests/unit/slimming-invariants-wave7.test.mjs`，锁定 `resolveDaemonPort` 边界、空输出不产生验证证据、失败写操作不清空验证证据、以及已删死符号不回流。
