# Qling Agent Core 5.0 — 内核全量审计报告

- **日期**：2026-11-19
- **仓库**：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`，`@qlingzzy/qling@1.5.0`）
- **静态架构基线**：359 个 `src/` 文件，8 个分层，`npm run dep:layers` 禁止逆向边 = `0`
- **REA 工具边界说明**：本机已安装 REA 技能（`C:\Users\Lenovo\.gemini\config\skills\reverse-engineer-anything\SKILL.md`），其明确规定对完整开源/本地源码仓库跳过二进制/ASAR 逆向（*"Skip REA for ordinary source-repository architecture analysis"*）。因此本次审计采用等效的**源码静态分析 + 分层依赖检查（`dep:layers`）+ 确定性基准测试套件**完成，所有结论均溯源至具体源码文件、行号与实测命令输出。

---

## 1. 工程基线与真实模块映射

| 逻辑能力 | 真实源码位置 | 核心职责 |
|---|---|---|
| **Agent Loop / 主循环** | `src/agent-loop.ts`, `src/agent/main-loop.ts` | 外层 transport 恢复、内层 turn 迭代、空响应检测、token 预算、停止条件评估 |
| **Intent & Decision Engine** | `src/agent/decision-engine.ts` | 7 维任务复杂度评估（`assessTaskComplexity`）、提示词约束抽取、冲突约束检测、决策台账（`DecisionLedger`） |
| **Planner / Task Plan** | `src/plan/task-plan.ts`, `src/tools/planner.ts`, `src/tools/todo.ts` | 结构化任务计划持久化、相关性校验与步骤追踪 |
| **Tool Registry & Capabilities** | `src/tools/index.ts`, `src/harness/tool-capability.ts`, `src/tools/scheduler.ts` | 静态/动态工具注册、BM25 工具检索、副作用/风险/幂等/并发策略分类（`classifyToolInvocation`） |
| **Tool Orchestrator & Executor** | `src/agent/tool-orchestrator.ts`, `src/pipeline/hooks.ts`, `src/pipeline/consistency-checker.ts` | 参数修复与解析、重复调用签名熔断、审批闸门、动作意图授权、Git 变更快照、输出卫生与 artifact offload |
| **Context Engineering** | `src/context-compactor.ts`, `src/context-tool-hygiene.ts`, `src/context-history-repair.ts` | 三层上下文压缩、确定性事实台账（`CompactionFactLedger`）、冲突剪枝、防毒检测、历史修复 |
| **Memory** | `src/memory.ts`, `src/memory/*` | 混合关键词/向量记忆检索、作用域/过期/敏感度隔离 |
| **Verification Engine** | `src/execution/verification-loop.ts`, `src/execution/staged-verifier.ts`, `src/execution/verification-stages.ts` | 写操作后分级验证、工作区指纹绑定、环境阻塞识别 |
| **Failure Recovery** | `src/execution/recovery-controller.ts`, `src/execution/recovery-strategy-planner.ts`, `src/execution/failure-classifier.ts` | 失败分类、按失败指纹排除无效策略、重试预算与无进展熔断 |
| **Outcome & Premature-Stop** | `src/session/outcome-evidence.ts`, `src/session/premature-stop.ts`, `src/session/goal-controller.ts` | 9 类过早放弃检测、诚实部分完成判定、终态证据核验 |
| **Mission & Persistence** | `src/mission/manager.ts`, `src/runtime/run-checkpoint.ts`, `src/persistence/atomic-json.ts` | Mission 生命周期状态机、原子持久化、孤儿进程/中断任务恢复 |
| **Security & Guardrails** | `src/guard/permissions.ts`, `src/guard/approval.ts`, `src/guard/content-filter.ts`, `src/harness/action-intent.ts` | 权限规则、一次性审批凭据绑定参数指纹、PII/注入扫描、动作意图授权 |

---

## 2. 六大内核架构图

### 2.1 内核分层架构图

```mermaid
flowchart TB
  foundation["foundation (27): types, runtime-paths, persistence"]
  core_services["core-services (21): memory, cost-budget, usage-ledger"]
  domain["domain (65): guard, plan, mission, harness, execution"]
  agent_runtime["agent-runtime (56): main-loop, tool-orchestrator, decision-engine, compactor"]
  adapters["adapters (43): tools, providers, mcp, computer-use, browser"]
  presentation["presentation (51): tui, dashboard, desktop"]
  cli["cli (66): commands, daemon, entrypoints"]

  cli --> presentation
  cli --> adapters
  cli --> agent_runtime
  presentation --> adapters
  presentation --> agent_runtime
  agent_runtime --> domain
  agent_runtime --> core_services
  agent_runtime --> foundation
  adapters --> domain
  adapters --> core_services
  adapters --> foundation
  domain --> core_services
  domain --> foundation
  core_services --> foundation
```

### 2.2 Agent 执行调用链

```mermaid
sequenceDiagram
  participant U as User / Mission
  participant ML as MainLoop (src/agent/main-loop.ts)
  participant DE as DecisionEngine
  participant CC as ContextCompactor
  participant LLM as Model Provider
  participant TO as ToolOrchestrator
  participant VL as VerificationLoop
  participant OE as OutcomeEvidence

  U->>ML: submit prompt
  ML->>DE: assessTaskComplexity & extractPromptConstraints
  loop Turn Iteration (bounded)
    ML->>CC: compactIfNeeded (preserve CompactionFactLedger)
    ML->>LLM: chat(messages, selectedTools)
    LLM-->>ML: assistant response / tool_calls
    alt has tool_calls
      ML->>TO: prepareToolCalls -> executePreparedTools
      TO-->>ML: observations + hygienic tool messages
      ML->>VL: runWriteToolVerification (if workspace mutated)
      VL-->>ML: pass / recover / pause / deliverable
    else final answer
      ML->>OE: detectPrematureStop & evaluateTaskResult
      OE-->>ML: accept / continue_repair / honest_partial
    end
  end
  ML-->>U: RunOutcome
```

### 2.3 工具执行流程图

```mermaid
flowchart LR
  Raw["RawToolCall"] --> Parse["parseToolArguments + repairToolArguments"]
  Parse --> Repeat["Repeat Signature Guard"]
  Repeat --> Validate["Schema Validate (Core 5.0 默认开启)"]
  Validate --> Intent["ActionIntent & Ownership & Reflection"]
  Intent --> Hooks["ToolPipeline PreToolUse & ApprovalGate"]
  Hooks --> Dispatch["createToolDispatcher -> Handler / MCP / CUA"]
  Dispatch --> Filter["ContentFilter & Untrusted Data-Plane Tagging"]
  Filter --> Observe["Mutation Snapshot + Fact Observation + RuntimeToolCallRecord"]
  Observe --> Hygiene["Path-Aware Budget + Artifact Offload -> Message"]
```

### 2.4 上下文流转图

```mermaid
flowchart LR
  Sys["Stable System Sections"] --> Window["Active Message Window"]
  User["User Prompts + Extracted Constraints"] --> Window
  Tool["Hygienic Tool Results + Artifact Refs"] --> Window
  Window --> Trigger{"Token > Threshold?"}
  Trigger -->|No| Repair["repairHistory -> LLM"]
  Trigger -->|Yes| Ledger["buildFactLedger (deterministic)"]
  Ledger --> Prune["detectConflicts + detectPoison"]
  Prune --> Summary["LLM Summary / Local Fallback + Breaker"]
  Summary --> ReInject["Inject CompactionFactLedger + Synthetic State"]
  ReInject --> Repair
```

### 2.5 Mission 生命周期图

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: acquire lease & ownerPid
  running --> blocked: waiting approval / human input
  blocked --> running: approved / resumed
  running --> succeeded: verified complete
  running --> exhausted: budget / max turns
  running --> failed: terminal error
  running --> canceled: user cancel
  queued --> canceled
  blocked --> canceled
```

### 2.6 错误恢复路径图

```mermaid
flowchart TD
  Err["Failure / Verification Fail"] --> Classify["classifyFailure -> category + fingerprint"]
  Classify --> Hard{"Hard Stop Category?"}
  Hard -->|Yes| Pause["Pause for Human Control"]
  Hard -->|No| SideEffect{"Non-Idempotent + Unknown Outcome?"}
  SideEffect -->|Yes| SafeGuard["Block Blind Retry -> Inspect / Verify State / Pause"]
  SideEffect -->|No| Planner["RecoveryStrategyPlanner.next(category, attempted, fingerprint)"]
  Planner --> Found{"Strategy Available & Budget > 0?"}
  Found -->|Yes| Recover["Inject Recovery Instruction + Retry/Shift Strategy"]
  Found -->|No| Pause
```

---

## 3. 内核 10 问深度诊断（源码证据驱动）

| # | 核心诊断问题 | 审计结论 | 源码证据 |
|---|---|---|---|
| 1 | 决策循环是否存在重复推理？ | **部分防护，已有效控制** | `src/agent/run-efficiency.ts` 与 `src/agent/tool-orchestrator.ts:355-376` 通过 `buildToolSignature` + `toolRepeatLimit` 阻断相同调用；`src/agent/decision-engine.ts` 提供 `analyzeStallAndStrategyShift`。 |
| 2 | 是否过早调用工具？ | **存在参数未校验即调用风险（Gap 1）** | `src/agent/tool-orchestrator.ts:600` 将 `checkToolConsistency` 藏在 `QLING_FEATURES_TOOL_SPEC_BOOST === "true"` 后，且 `src/pipeline/consistency-checker.ts:20-22` 仅读 `paramSchema` 忽略 JSON Schema `parameters`，默认情况下缺必填参/错类型参数直接落入 handler。 |
| 3 | 是否缺乏明确的任务完成条件？ | **已建立较完善框架，但非代码产物校验偏弱（Gap 5）** | `src/session/outcome-evidence.ts`、`src/session/premature-stop.ts` 实现了 9 类过早放弃检测与终态证据核验；但 `src/execution/verification-loop.ts:249-250` 对 `.md/.docx/.txt/.pdf` 直接返回 `deliverable`，未校验文件存在性/非空/结构化格式（JSON/Markdown）。 |
| 4 | 是否存在无限循环或无效重试？ | **已有三层熔断** | `prepareToolCalls` 签名重复上限、`RecoveryController` 同指纹无进展排除表 + 策略预算、`ContextCompactor` 连续摘要失败熔断器。 |
| 5 | 是否能够正确理解工具返回结果？ | **存在标准化包络缺失（Gap 2）** | `ToolResult`（`src/types.ts:22-33`）缺少显式 `sideEffectStatus` / `retryable` / `untrusted` 语义字段，下游恢复逻辑难以区分"已提交"、"未产生副作用"和"超时后副作用未知"。 |
| 6 | 是否能够在执行中修正错误计划？ | **已具备策略切换与动态计划能力** | `src/execution/recovery-strategy-planner.ts:40-61` 按失败指纹排除失效策略；`src/agent/decision-engine.ts` 支持停滞检测与策略切换。 |
| 7 | 是否会遗忘早期任务约束？ | **已通过确定性事实台账大幅缓解** | `src/context-compactor.ts:190-199` 提取 `CompactionFactLedger`（修改文件、验证结果、反复失败、合成状态块）并在压缩后确定性重注入；`src/agent/decision-engine.ts` 抽取并校验提示词约束。 |
| 8 | 是否能判断结果已经满足用户目标？ | **代码类强、产物类需补强** | `src/execution/verification-loop.ts` 与 `src/session/outcome-evidence.ts` 对代码测试验证严格（含工作区指纹一致性检查）；对结构化文件/文档产物需补齐确定性校验器。 |
| 9 | 是否会在失败后重复执行有副作用的操作？ | **存在高风险缺口（Gap 2 & Gap 3）** | `src/agent/tool-orchestrator.ts:913-921` 从未把超时/取消的非幂等工具标记为 `unknown_outcome`；`src/execution/recovery-strategy-planner.ts:12` 的 `tool_execution` 策略包含 `retry_tool_once`，但未检查工具是否幂等或副作用状态是否未知。 |
| 10 | 是否存在模型输出与实际工具结果不一致或受注入污染的问题？ | **存在默认信任边界缺口（Gap 4）** | `src/agent/tool-orchestrator.ts:886` 仅在 `guardConfig.enabled && content_filter.enabled` 时扫描注入；默认配置下外部工具（`web_fetch`/`browser_*`/`mcp__*`）输出无数据面边界标记，且 `src/guard/content-filter.ts:27-39` 缺少中文提示注入与角色伪造模式。 |

---

## 4. Pre-5.0 确定性基线评测结果

实测时间：2026-11-19 21:13 (+08:00)，命令：`node scripts/eval-*.mjs`

| 评测脚本 | 状态 | 耗时 | 关键实测指标 |
|---|---|---|---|
| `scripts/eval-smoke.mjs` | **PASS** | 608 ms | 全量 smoke 检查通过 |
| `scripts/eval-recovery.mjs` | **PASS** | 66 ms | 15 fixtures，`finalSuccessRate=1.0`，`automaticRecoverySuccessRate=1.0`，`repeatedFailureRate=0` |
| `scripts/eval-context.mjs` | **PASS** | 71 ms | 2/2 assertions（stable-prefix hash + redaction） |
| `scripts/eval-memory.mjs` | **PASS** | 13,928 ms | 500 queries / 2003 cards，`recallAt5=1.0`，`mrr=1.0`，`leakage={secret:0, expired:0, crossProject:0}` |
| `scripts/eval-long-run.mjs` | **PASS** | 16,936 ms | 1440 turns / 24h virtual-time / 5772 events / WAL recovery & checksum quarantine |
| `scripts/eval-multi-agent.mjs` | **PASS** | 60 ms | 2/2 assertions（ownership conflict detection） |
| `scripts/eval-harness.mjs` | **PASS** | 84 ms | 4/4 assertions（capability classification & evidence） |
| `scripts/eval-agent-security.mjs` | SKIP | 69 ms | `QLING_EVAL_LLM` 未开启 |
| `scripts/eval-agent-coding.mjs` | SKIP | 58 ms | `QLING_EVAL_LLM` 未开启 |

**基线总结**：Qling 现有内核的记忆隔离、长跑 WAL 恢复、分层架构纪律已经非常扎实；但针对 **Core 5.0 的 5 个实证缺口**（默认 JSON Schema 运行时参数校验、副作用未知状态标记、非幂等副作用安全恢复护栏、默认外部工具输出提示注入边界、多类型产物确定性验证 + 统一 10 维对抗评测基准），存在明确的高收益增量进化空间。
