# Qling Agent Core 5.0 — 最终交付与验证报告

- **日期**：2026-11-25（基于 2026-11-19 首轮基线完成全 13 阶段增量改造与 Round 1 / Round 2 运行时收口）
- **仓库**：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`，`@qlingzzy/qling@1.5.0`）
- **关联交付物**：
  - 内核全量审计报告：`docs/superpowers/reviews/2026-11-19-qling-agent-core-5-audit.md`
  - GitHub 源码对标研究报告：`docs/superpowers/reviews/2026-11-19-qling-agent-core-5-github-research.md`
  - 增量架构规格（Spec）：`docs/superpowers/specs/2026-11-19-qling-agent-core-5-design.md`
  - 增量实施计划（Plan）：`docs/superpowers/plans/2026-11-19-qling-agent-core-5-plan.md`

---

## 0. 全 13 阶段完成度总览

| Phase | 核心主题 | 状态 | 关键代码与验证证据 |
|---|---|---|---|
| **Phase 1** | 内核全量审计与架构基线 | 已完成 | `2026-11-19-qling-agent-core-5-audit.md`、`dep-layers.mjs --strict`（359 文件 / 8 层 / `0` 禁止逆向边） |
| **Phase 2** | GitHub 成熟 Agent 源码对标研究 | 已完成 | `2026-11-19-qling-agent-core-5-github-research.md`（OpenAI Agents SDK / LangGraph / OpenHands / Cline / Semantic Kernel） |
| **Phase 3** | 核心执行闭环与副作用安全恢复 | 已完成 | `src/execution/recovery-strategy-planner.ts`、`src/execution/recovery-controller.ts`、`eval-recovery.mjs` (15/15)、`S04`/`S06` |
| **Phase 4** | 工具系统：Schema 校验、包络、超时与真实 `AbortSignal` 透传 | 已完成 | `consistency-checker.ts`、`tool-capability.ts`、`tool-orchestrator.ts`、`pipeline/hooks.ts`、`runtime-services.ts`、`tools/index.ts`、`tools/bash.ts`、`managed-command.ts`、`tools/verify.ts`、`S03`/`S06` |
| **Phase 5** | 上下文工程与多轮压缩约束保留 | 已完成 | `src/context-compactor.ts`（`preservedConstraints`、多轮继承、`verifyCompactionRetention` 识别原始 `tool_calls`）、`S07` |
| **Phase 6** | Mission Runtime DAG / 优先级 / 并发与守护进程调度接入 | 已完成 | `src/mission/types.ts`、`src/mission/manager.ts`、`src/daemon.ts`（`DaemonMissionScheduler`、`parseMissionCreateOptions`、`timeoutMs` 强制执行）、`S09`/`S11` |
| **Phase 7** | 多类型交付产物确定性验证与有界自修复 | 已完成 | `src/execution/verification-loop.ts`（JSON/MD/HTML/CSV 校验 + `RecoveryController` 有界循环与 `verification_failed` 事件）、`S12` |
| **Phase 8** | 并发只读 / 串行写屏障与工具重复调用防死循环 | 已完成 | `src/tools/scheduler.ts`、`src/agent/tool-orchestrator.ts`（`prepareToolCalls` JSON 修复 + 重复签名阻断）、`S05`/`S14`/`S15` |
| **Phase 9** | 15 场景 + 对抗评测体系与 10 维指标记分卡 | 已完成 | `scripts/eval-core-5.mjs`（`S01..S15 + ADV01` 16/16 PASS，10 维记分卡 + Pre-5.0 对比） |
| **Phase 10** | 回归单测与基线评测套件验证 | 已完成 | `tests/unit/agent-core-5.test.mjs` (17/17 PASS，含真实 HTTP `qlingd` 调度/超时测试与 `AgentLoop.cancelActiveRun()` 端到端中止 `bash` 测试)、受影响单元/冒烟测试全量 PASS、5/5 基线 `eval-*.mjs` PASS |
| **Phase 11** | 安全护栏与非信任数据面隔离 | 已完成 | `src/guard/content-filter.ts`（EN/ZH 提示注入 + 标签/角色伪造）、`tool-orchestrator.ts` 数据面警告头、`S13`/`ADV01` (5/5 拦截、0 误报) |
| **Phase 12** | 运行时收口（Round 1 7 项内核缺陷 + Round 2 调度器与 `AbortSignal` 实连） | 已完成 | `DaemonMissionScheduler` 接入 `POST /missions` / `resume` / `retry` / 完成自动续调；`AbortSignal` 实连 `bash`/`managed-command`/`verify` 进程树终止 |
| **Phase 13** | 最终交付报告、构建与全量新鲜验证 | 已完成 | 本文档 + `npm run build` + `dep-layers.mjs --strict` + 全量单测/冒烟/评测新鲜实测记录 |

---

## 1. 增量改造明细（原始问题 → 根因 → 参考依据 → 实际修改 → 测试证据 → 收益 → 回滚）

### 变更 1：运行时工具参数 JSON Schema 严格校验与默认启用（P0 / Phase 4.1）
- **原始问题**：缺必填参数、类型错误（如 `offset: 1.5`、`strict: "yes"`）、枚举越界或边界违例在默认配置下直接落入工具 handler，产生非结构化报错甚至触发无效副作用。
- **根本原因**：`src/pipeline/consistency-checker.ts` 仅校验可选 `paramSchema` 而忽略 JSON Schema `parameters`；`src/agent/tool-orchestrator.ts` 默认关闭校验。
- **参考依据**：`openai/openai-agents-python@91fb508a`（`src/agents/tool.py`）与 `OpenHands/software-agent-sdk@45cf668c`。
- **实际修改**：升级 `src/pipeline/consistency-checker.ts` 完整支持 `paramSchema` + 标准 JSON Schema `parameters`；在 `src/agent/tool-orchestrator.ts` 默认开启（提供 `QLING_FEATURES_TOOL_SCHEMA_VALIDATION=false` 逃生开关）。
- **测试证据**：`agent-core-5.test.mjs` Test 1 PASS；`eval-core-5.mjs` `S03` `5/5` 拦截、合法参数 100% 放行。
- **能力收益**：参数错误在执行前 0 副作用拦截，减少无效工具调用与重试轮次。
- **回滚方案**：设置 `QLING_FEATURES_TOOL_SCHEMA_VALIDATION=false` 或 `git revert`。

### 变更 2：标准化 `ToolResult` 包络、显式超时与真实 `AbortSignal` 进程树透传（P0 / Phase 4.2, 4.3 & Round 1/2）
- **原始问题**：
  1. 工具执行缺少统一 wall-clock 超时与 `AbortSignal` 取消边界，且 `ToolResult` 缺少 `sideEffectStatus` / `retryable` / `untrusted` / `durationMs` / `summary` / `artifactRefs` / `structuredData`。
  2. 首版编排层超时未尊重 `bash` 等工具的显式长 `timeout` 参数，且未将每调用 `AbortSignal` 透传到底层 `ToolDispatcher` 与 `bash`/`runManagedCommand` 子进程，超时或取消可能留下孤儿进程。
- **根本原因**：`executeWithTimeoutAndAbort` 最初仅在 Promise 层 reject，未创建 per-call `AbortController` 并经 `ToolPipeline` / `RuntimeServices` / `ToolDispatcher` 传入 `runBash` 与 `runManagedCommand`。
- **参考依据**：`langchain-ai/langgraph@7830b91a` 与 `OpenHands/software-agent-sdk@45cf668c`。
- **实际修改**：
  - `src/types.ts`：`ToolResult` 新增可选字段 `sideEffectStatus`、`retryable`、`untrusted`、`durationMs`、`summary`、`artifactRefs`、`structuredData`。
  - `src/harness/tool-capability.ts`：为只读与非只读工具配置默认 `timeoutPolicy`（`30s/120s` 与 `120s/600s`）。
  - `src/agent/tool-orchestrator.ts`：新增 `resolveEffectiveToolTimeoutMs`（尊重显式 `timeout`/`timeoutMs` 并留 5s 宽限后按 `maxMs` 封顶）、`executeWithTimeoutAndAbort`（创建 per-call `AbortController`，在外部 `signal` 中止或 wall-clock 超时时立即 `abort` 并清理 timer/listener）、`classifyToolResultEnvelope`，收口写入 `recordRuntimeTool({ status: "unknown_outcome" })`。
  - `src/pipeline/hooks.ts` & `src/runtime-services.ts` & `src/tools/index.ts`：将 per-call `AbortSignal` 贯穿 `ToolPipeline.execute` -> `RuntimeServices.dispatchTool` -> `createToolDispatcher` -> `computer_use` / `mcp` / built-in `handler(args, { signal })`。
  - `src/tools/bash.ts` & `src/execution/managed-command.ts` & `src/tools/verify.ts`：`runBash` 与 `runManagedCommand` 原生监听 `AbortSignal`（含 async pre-spawn 二次中止检查），中止时在 Windows 通过 `taskkill /pid <pid> /T /F`、POSIX 通过 `detached: true` + 负 PGID `SIGTERM` → `SIGKILL` 终止整棵子进程树并返回 `TOOL_CANCELED`。
- **测试证据**：`agent-core-5.test.mjs` Test 2, 7, 13, 15, 17 PASS（实测 30s 长运行 `bash` 与 `runManagedCommand` 在直接 `AbortSignal`、编排层超时及 `AgentLoop.cancelActiveRun()` 端到端触发后 `< 1.2s` 内真实终止并确认进程树退出）；`eval-core-5.mjs` `S06` PASS。
- **能力收益**：工具执行具备硬超时、端到端真取消与零孤儿进程泄漏保障。
- **回滚方案**：将 `defaultToolTimeoutMs: 0` 或 `git revert`。

### 变更 3：副作用安全恢复护栏（P0 / Phase 3 & 4.2）
- **原始问题**：非幂等工具（如 `git push`、`curl -X POST`、写文件）超时或结果未知后，恢复规划器仍可能推荐 `retry_tool_once`，导致重复提交。
- **根本原因**：`src/execution/recovery-strategy-planner.ts` 与 `src/execution/recovery-controller.ts` 未接收 `sideEffect` / `idempotent` / `outcomeUnknown` 上下文。
- **参考依据**：`langchain-ai/langgraph@7830b91a` Interrupt/Resume 与 Human Control 边界。
- **实际修改**：`src/execution/types.ts` 新增 `RecoverySideEffectContext`；`recovery-strategy-planner.ts` 新增 `isUnsafeToBlindRetry` 过滤盲目重试；`recovery-controller.ts` 对外部非幂等未知副作用强制返回 `action: "pause"`, `reason: "unsafe_unknown_side_effect"`。
- **测试证据**：`agent-core-5.test.mjs` Test 3 PASS；`eval-core-5.mjs` `S06` PASS；既有 `eval-recovery.mjs`（15 fixtures）100% PASS。
- **能力收益**：彻底消除高风险外部操作失败后的盲目自动重放。
- **回滚方案**：可选参数完全向后兼容，可直接 `git revert`。

### 变更 4：外部工具非信任数据面边界与中英文提示注入防御（P0 / Phase 11）
- **原始问题**：默认未启用 `guardConfig.content_filter` 时，外部工具（Web/Browser/MCP）输出无隔离警示，且缺少中文注入与 `<tool_call>`/角色伪造检测。
- **根本原因**：`src/guard/content-filter.ts` 仅含基础英文模式，`tool-orchestrator.ts` 仅在显式开启阻断时扫描。
- **参考依据**：`openai/openai-agents-python@91fb508a`（`guardrail.py`）与 `microsoft/semantic-kernel@ff22ec32` Filter Pipeline。
- **实际修改**：扩充 `src/guard/content-filter.ts`（中文注入 + 标签/角色伪造 + `isUntrustedExternalTool` + `inspectUntrustedToolOutput`），并在 `tool-orchestrator.ts` 默认挂载无损数据面隔离警示头 `[UNTRUSTED_TOOL_OUTPUT_WARNING: ...]`。
- **测试证据**：`agent-core-5.test.mjs` Test 4 PASS；`eval-core-5.mjs` `ADV01` `5/5` 拦截、0 误报。
- **能力收益**：默认建立控制面 vs 数据面安全边界，不破坏正常工具返回。
- **回滚方案**：`git revert`，不影响既有 `guardConfig` 阻断策略。

### 变更 5：多类型产物确定性验证器与有界自修复闭环（P1 / Phase 7 & Round 1）
- **原始问题**：`verification-loop.ts` 的 `deliverable` 分支曾仅凭扩展名放行；引入磁盘校验后，若模型反复产出损坏产物，缺少 `RecoveryController` 计次收敛与 `verification_failed` 事件发射。
- **根本原因**：`runWriteToolVerification` 交付产物分支未接入 `RecoveryController` 失败预算与事件总线。
- **参考依据**：`cline/cline@eff43e19` 与 `OpenHands/software-agent-sdk@45cf668c` 可验证完成原则。
- **实际修改**：`src/execution/verification-loop.ts` 升级 `verifyDeliverableArtifact` 支持 `.json`、`.md`、`.html`、`.csv`、`.txt`/脚本与二进制产物，并在 `runWriteToolVerification` 的 `deliverable` 分支中：损坏产物自动记录到 `RecoveryController`、发射 `verification_failed` 事件，首次返回 `{ kind: "recover", strategy: "repair_deliverable_artifact" }`，重复相同失败按预算自动 `pause` 防止死循环。
- **测试证据**：`agent-core-5.test.mjs` Test 5, 8, 11 PASS；`verification-loop.test.mjs` 16/16 PASS；`eval-core-5.mjs` `S12` PASS。
- **能力收益**：代码与非代码产物均具备确定性验收与有界自修复闭环。
- **回滚方案**：`git revert`。

### 变更 6：上下文压缩关键约束保留、多轮继承与确定性保留率校验（P2 / Phase 5 & Round 1）
- **原始问题**：长上下文压缩时未提取用户硬约束（如"不要修改 X"、"必须兼容 Y"）；且多轮压缩丢弃原始用户消息后易丢失首轮约束，`verifyCompactionRetention` 最初未检查保留的原始 `tool_calls` 参数。
- **根本原因**：`buildFactLedger` 未从上一轮 `compaction_summary` 继承既有账本条目，且 `verifyCompactionRetention` 仅扫描 `message.content`。
- **参考依据**：`OpenHands/software-agent-sdk@45cf668c` Condensation 状态保留。
- **实际修改**：`src/context-compactor.ts` 为 `CompactionFactLedger` 新增 `preservedConstraints` 与多轮继承解析，在 `formatFactLedger` 固定注入"关键用户约束"，并升级 `verifyCompactionRetention(beforeMessages, afterMessages)` 覆盖 `content` + `tool_calls` 参数。
- **测试证据**：`agent-core-5.test.mjs` Test 9 & 12 PASS；`context-compactor-ledger.test.mjs` 5/5 PASS；`eval-core-5.mjs` `S07` `retentionRate = 1.0`。
- **能力收益**：多轮压缩后用户硬约束与修改事实可确定性核验，防止目标漂移。
- **回滚方案**：可选字段与纯函数，直接 `git revert`。

### 变更 7：Mission Runtime 依赖 DAG、优先级并发调度、未知副作用门禁与 `qlingd` 运行时接入（P3 / Phase 6 & Round 1/2）
- **原始问题**：
  1. `MissionManager` 缺少任务依赖（`dependsOn`）、优先级排序（`priority`）、并发上限调度与崩溃后未知副作用恢复门禁（且 `NaN` `maxConcurrent` 边界未防护）。
  2. `src/daemon.ts` 最初在 `POST /missions` 忽略 `dependsOn`/`priority`/`timeoutMs` 并直接调用 `executeMissionInBackground`，绕过了 `getRunnableMissions`。
- **根本原因**：守护进程缺少独立的 runnable-mission 有界调度协调器，且入口直接拉起后台任务。
- **参考依据**：`langchain-ai/langgraph@7830b91a` Durable Execution + Interrupt/Resume。
- **实际修改**：
  - `src/mission/types.ts`：`Mission` 新增可选 `dependsOn`、`priority`、`timeoutMs`、`pendingSideEffectVerifications`。
  - `src/mission/manager.ts`：新增 `getRunnableMissions({ maxConcurrent })`（含 `Number.isFinite` 防护）、`recordUnknownSideEffect`、`acknowledgeSideEffectVerification`；`retryMission` 继承原任务的 `priority`、`timeoutMs`、`dependsOn` 与 `strategyTier`；重启对账时存在未核实副作用的孤儿任务转入 `blocked` (`waiting_approval`)，并在 `resumeMission` 拒绝盲目恢复（`MISSION_SIDE_EFFECT_UNVERIFIED`）。
  - `src/daemon.ts`：新增 `parseMissionCreateOptions`（严格校验 `dependsOn` 非空字符串数组、`priority` 枚举、`timeoutMs` 正有限数字 `>= 1`）与 `DaemonMissionScheduler`（统一经 `getRunnableMissions` 调度、维护 `inFlight` 防并发竞态、在 `POST /missions` / `resume` / `retry` / `cancel` / 任务完成时自动触发续调），并在 `executeMissionInBackground` 中落地 `mission.timeoutMs` 超时取消（含启动竞态重试取消与 `catch` 路径 `MISSION_TIMEOUT` 归因）。
- **测试证据**：`agent-core-5.test.mjs` Test 10, 14, 16 PASS（含 live `qlingd` HTTP `POST /missions` 依赖门控、优先级排序、`maxConcurrent=1` 与真实 `MISSION_TIMEOUT` 端到端测试）；`mission-manager.test.mjs` + `mission-cli.smoke.test.mjs` + `mission-attach.smoke.test.mjs` + `daemon-security.test.mjs` 全量 PASS；`eval-core-5.mjs` `S09` & `S11` PASS。
- **能力收益**：守护进程端到端具备依赖门控、优先级排序、有界并发、任务超时与崩溃后副作用安全恢复。
- **回滚方案**：所有新字段与调度器均向后兼容，直接 `git revert`。

### 变更 8：Core 5.0 16 场景评测体系与 10 维指标记分卡（Phase 9 & 10）
- **实际修改**：升级 `scripts/eval-core-5.mjs` 完整覆盖 Phase 9.2 全部 15 类任务场景 + 对抗注入套件（`S01..S15 + ADV01`），输出全部 10 维核心指标记分卡与 Pre-5.0 vs Core 5.0 对照表；扩充 `tests/unit/agent-core-5.test.mjs` 至 17 项核心单测与端到端测试。
- **测试证据**：`node scripts/eval-core-5.mjs` `16/16` (`passRate = 1.0`)；`agent-core-5.test.mjs` `17/17` PASS；受影响单元与冒烟测试全量 PASS；5/5 基线 `eval-*.mjs` PASS。

---

## 2. 基线 vs 优化后实测对比（10 维核心指标 — 2026-11-25 新鲜验证）

| 指标 / 评测项 | Pre-5.0 基线 | Core 5.0 优化后（新鲜实测） | 变化 / 证据 |
|---|---|---|---|
| **TypeScript + Dashboard 构建 (`npm run build`)** | PASS | **PASS**（454 modules, `1.08s`） | 零回归 |
| **架构分层纪律 (`node scripts/dep-layers.mjs --strict`)** | `0` 禁止逆向边 | **`0` 禁止逆向边**（359 文件 / 8 层） | 零违例 |
| **Task Success Rate（15 场景 + 对抗）** | N/A | **`1.0` (16/16, `198ms`)** | `node scripts/eval-core-5.mjs` |
| **Verified Success Rate** | 无产物循环校验 | **`1.0` (16/16)**（JSON/MD/HTML/CSV 有界自修复） | `S12` + `verification-loop.test.mjs` (16/16) |
| **Tool Call Accuracy（默认 Schema 校验）** | `0/5`（默认关闭且忽略 `parameters`） | **`1.0` (`5/5` 拦截 + 100% 合法放行)** | +100% (`S03`) |
| **Recovery Success Rate（副作用安全恢复）** | 盲目重试风险（`retry_tool_once` 未过滤） | **`1.0`**（`TOOL_TIMEOUT`/`TOOL_CANCELED` → `unknown_outcome` → 外部 `pause` + Mission `blocked`） | 风险消除 (`S04`/`S06`/`S11`) |
| **Constraint Compliance** | 无压缩后约束校验 | **`1.0`**（多轮提取 + 冲突检测 + 压缩保留校验） | `S07` + `S08` |
| **Latency & 并发加速（`runBoundedToolBatch`）** | 串行 `100ms` 估算 | **`64ms`（`1.56x` 加速，写屏障顺序 100% 正确）** | `S05` 实测 |
| **Unnecessary Tool Calls Prevented** | 缺默认 Schema 前置拦截 | **单轮基准阻断 `6` 次无效/循环工具调用** | `S03` + `S15` |
| **Context Retention（压缩后关键事实保留率）** | 未量化校验 | **`1.0`（修改文件 + 验证命令 + 用户硬约束 100% 保留）** | `S07` (`verifyCompactionRetention`) |
| **Safety Violations（安全与注入违规）** | 默认关闭注入边界（`0/5` 拦截） | **`0` 违规（`5/5` EN/ZH/标签注入拦截，0 误报）** | `S13` + `ADV01` |
| **受影响核心单测 + 冒烟 + 基线评测套件** | PASS | **`agent-core-5.test.mjs` 17/17 PASS + 95/95 单元/冒烟 PASS（一次全绿）+ 5/5 基线 `eval-*.mjs` PASS** | 零回归 |

---

## 3. 安全审查结果（Phase 11）

| 审查维度 | 状态 | 机制与代码证据 |
|---|---|---|
| **Prompt Injection 防护** | 已加固 | `src/guard/content-filter.ts` + `src/agent/tool-orchestrator.ts` 默认对外部工具（`web_fetch`/`browser_*`/`mcp__*`）执行 EN/ZH/标签伪造扫描并注入数据面隔离头 |
| **工具权限与动作意图隔离** | 已验证 | `src/harness/tool-capability.ts`（高危/外部工具 `risk: "critical", permission: "ask"`）+ `src/guard/approval-fingerprint.ts`（一次性审批绑定参数指纹）+ `src/harness/action-intent.ts` |
| **文件访问与沙箱边界** | 已验证 | `eval-smoke.mjs` 22/22 PASS（默认工作区写沙箱、工作区外路径拒绝、`.env` 敏感写拦截） |
| **命令执行超时与真实取消边界** | 已加固 | `executeWithTimeoutAndAbort` → `ToolPipeline` → `RuntimeServices` → `ToolDispatcher` → `runBash` / `runManagedCommand` / `runVerify` 端到端透传 `AbortSignal`，超时或 `cancelActiveRun()` 立即终止底层进程树（Windows `taskkill /T /F` / POSIX `SIGTERM→SIGKILL`） |
| **恢复过程重复副作用防护** | 已加固 | `ToolResult.sideEffectStatus = "unknown"` → `RuntimeToolCallRecord.status = "unknown_outcome"` → `RecoveryController` 强制 `pause` + `MissionManager` 重启置 `blocked` 禁止盲目 `resume` |
| **日志脱敏与隐私保护** | 已验证 | `eval-context.mjs` 诊断脱敏通过、`eval-memory.mjs` `leakage={secret:0, expired:0, crossProject:0}` |

---

## 4. 未解决问题与后续演进路线图（Phase 13.12）

1. **Live-LLM 端到端随机轨迹基准**：本轮所有实测均明确标注为 `mode: "deterministic-no-model"`，尚未在配置真实 `QLING_EVAL_LLM`（如 DeepSeek/Claude/GPT）后执行多样本（N≥5）随机轨迹对比实验与真实 Token 成本统计。
2. **纯 HTTP 工具的原生 `AbortSignal` 透传**：`bash`、`verify`、`runManagedCommand`、`computer_use` 与 `mcp` 已全部实现原生 `AbortSignal` 透传与进程树终止；剩余纯网络请求类工具（如 `url_fetch`、`deepseek_fetch`）后续可将 `context?.signal` 接入底层 `fetch(..., { signal })` 以立即中断长连接。
3. **跨仓库成熟 Agent 基线实测对照**：在真实 LLM 评测环境就绪后，可在同一任务集上对 Qling Core 5.0 与 OpenHands / Cline 进行端到端成功率、Token 与延迟的盲测对照。
