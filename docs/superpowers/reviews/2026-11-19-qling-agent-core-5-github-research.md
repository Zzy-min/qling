# 《Qling Agent Core 源码对标研究报告》

- **日期**：2026-11-19
- **研究方式**：通过 `git ls-remote` 获取各目标仓库真实 `HEAD` Commit SHA，通过 `raw.githubusercontent.com` 核验 `LICENSE`、README 与核心源码模块，对照 Qling 现有实现提炼可落地的增量工程设计。
- **前提纠偏记录**：原始研究清单中的 `microsoft/agent-framework` 在 GitHub 实际返回 `Repository not found`。经 `git ls-remote` 核实，微软官方公开维护的两大 Agent 内核仓库为 `microsoft/autogen` 与 `microsoft/semantic-kernel`，本次对标已替换为这两个真实存在的官方仓库。

---

## 1. 对标仓库真实基线清单与深度评估矩阵

| 项目 | GitHub 仓库 | 核验 Commit SHA (`HEAD`) | 实际核心源码位置 | 关键算法与控制流程 | 技术优势 | 已知局限 | Qling 适配性 | 迁移复杂度 | 许可证与依赖风险 |
|---|---|---|---|---|---|---|---|---|---|
| **OpenHands SDK** | `OpenHands/software-agent-sdk` | `45cf668c` | `openhands-sdk/openhands/sdk/agent/`, `conversation/state.py`, `context/condenser/` | 事件驱动 Action/Observation 循环、不可变 ConversationState、确定性 Context Condensation 状态保留 | 状态机边界清晰、压缩不丢关键事实、强沙箱隔离 | Python 生态重、容器运行时启动开销高 | **高**（吸收 Condensation 台账与包络语义） | 低（思想迁移，零运行时依赖） | MIT，无传染性风险 |
| **LangGraph** | `langchain-ai/langgraph` | `7830b91a` | `libs/langgraph/langgraph/pregel/`, `checkpoint/base/` | Pregel 超步图执行、Checkpointer 持久化、Interrupt/Resume 人工中断点与节点重试 | 持久化与断点续跑模型极严谨、副作用边界明确 | 图 DSL 学习曲线陡、对简单任务过度抽象 | **高**（吸收 Interrupt/Resume 与不可重放副作用门禁） | 中（轻量接入现有 MissionManager/RecoveryController） | MIT，无传染性风险 |
| **Microsoft AutoGen** | `microsoft/autogen` | `83909851` | `python/packages/autogen-core/`, `autogen-agentchat/` | 分层 Actor Runtime、消息路由、多 Agent 协作与显式 TerminationCondition | 多 Agent 通信解耦、异步扩展性好 | 多 Agent 协调开销与 Token 消耗高、错误归因复杂 | **中**（仅借鉴终止条件与单/多 Agent 收益门禁） | 低（不引入重型总线） | MIT，无传染性风险 |
| **Microsoft Semantic Kernel** | `microsoft/semantic-kernel` | `ff22ec32` | `python/semantic_kernel/filters/`, `connectors/ai/` | Function Invocation Filter Pipeline（调用前/后拦截与安全过滤） | 安全护栏与工具执行完全正交解耦 | 抽象层级较多、样板代码偏重 | **高**（强化现有 `ToolPipeline` 与默认注入边界） | 低（沿用现有 hooks 机制） | MIT，无传染性风险 |
| **OpenAI Agents SDK** | `openai/openai-agents-python` | `91fb508a` | `src/agents/run.py`, `src/agents/tool.py`, `src/agents/guardrail.py`, `src/agents/handoffs.py` | Runner 循环、严格 JSON Schema/Pydantic 工具参数校验、并发 Input/Output Guardrails、轻量 Handoff | API 极简、工具契约校验严格、护栏一等公民 | 强绑定 OpenAI 风格协议、长任务持久化较薄 | **极高**（直接落地 JSON Schema 默认校验与 Guardrail 数据面隔离） | 低 | MIT，无传染性风险 |
| **Cline** | `cline/cline` | `eff43e19` | `src/core/task/index.ts`, `src/core/assistant-message/`, `src/core/checkpoints/` | 单 Agent 强闭环 Coding Loop、工具审批门禁、Git Shadow Checkpoint、Diff 校验 | 工程实战极强、单 Agent 闭环高可靠 | 强耦合 VS Code 宿主 API 与 UI 状态 | **高**（强化单 Agent 闭环、产物验证与工作区快照） | 低 | Apache-2.0（需保留 NOTICE，不直接复制代码） |
| **Roo Code** | `RooCodeInc/Roo-Code` | `b867ec91` | `src/core/task/`, `src/core/modes/`, `src/core/sliding-window/` | Mode 角色权限隔离、子任务委托、滑动窗口上下文裁剪 | 工具权限按模式细粒度收敛 | 同样耦合编辑器宿主、子任务上下文同步易膨胀 | **中**（对齐现有 Subtask 只读/所有权隔离） | 低 | Apache-2.0（仅借鉴模式，不直接引入代码） |
| **Continue** | `continuedev/continue` | `5522c6f4` | `core/llm/`, `core/context/providers/`, `core/tools/` | 多 Provider 模型适配、可插拔 Context Providers、按需代码上下文检索 | 模型适配层成熟、上下文组装模块化 | Agent 自主长程恢复能力弱于专职 Agent 内核 | **中**（对齐现有 Provider/Context Pipeline 分层） | 低 | Apache-2.0（仅借鉴分层思路） |

---

## 2. 六大内核维度源码级对比与 Qling 吸收决策

### 2.1 工具调用契约与运行时参数校验
- **成熟项目做法**：
  - `openai/openai-agents-python` (`src/agents/tool.py`) 与 `OpenHands/software-agent-sdk` 在工具执行前强制按 JSON Schema / Pydantic 模型校验参数类型、必填字段、枚举与数值边界，并在失败时向模型返回**结构化、可自修复的校验错误**，避免无效调用进入真实执行器。
- **Qling 现状与差距**：
  - Qling 已有 `checkToolConsistency`（`src/pipeline/consistency-checker.ts`），但仅校验 `paramSchema` 而忽略占绝大多数工具的 JSON Schema `parameters`，且默认被环境变量 `QLING_FEATURES_TOOL_SPEC_BOOST` 关闭。
- **Qling 5.0 落地决策**：
  - 升级 `checkToolConsistency` 支持同时校验 `paramSchema` 和标准 JSON Schema `parameters`（`required`、`type`、`enum`、`minLength`/`maxLength`、`minimum`/`maximum`、`pattern`），并在 `tool-orchestrator.ts` 中默认启用（可通过 `QLING_FEATURES_TOOL_SCHEMA_VALIDATION=false` 回退）。

### 2.2 工具执行结果包络与副作用安全恢复
- **成熟项目做法**：
  - `langchain-ai/langgraph` 与 `OpenHands/software-agent-sdk` 明确区分**幂等读操作**与**非幂等副作用操作**；当带副作用的节点因超时、中断或进程崩溃而结果不明时，Checkpoint 恢复阶段禁止盲目自动重放，必须先做状态核查或转交人工审批。
- **Qling 现状与差距**：
  - Qling 已有 `classifyToolInvocation`（`src/harness/tool-capability.ts`）和 `RuntimeToolCallRecord.status = "unknown_outcome"`（`src/runtime/types.ts`），但 `tool-orchestrator.ts` 在工具超时/取消/崩溃时仍统一记为 `"failed"`，`ToolResult` 缺少 `sideEffectStatus` / `retryable` 字段，且 `RecoveryStrategyPlanner` 在 `tool_execution` 失败时仍可能推荐 `retry_tool_once`。
- **Qling 5.0 落地决策**：
  - 扩展 `ToolResult` 增加可选标准包络字段：`sideEffectStatus?: "none" | "committed" | "unknown"`、`retryable?: boolean`、`untrusted?: boolean`。
  - 在 `tool-orchestrator.ts` 中根据 `capability.sideEffect`、`capability.idempotent` 与错误类型（超时/取消/崩溃）自动标记 `sideEffectStatus = "unknown"` 与 `RuntimeToolCallRecord.status = "unknown_outcome"`。
  - 在 `RecoveryStrategyPlanner` 与 `RecoveryController` 中加入副作用安全上下文：当 `!idempotent && (outcomeUnknown || sideEffect === "external")` 时，自动禁止盲目 `retry_tool_once`，强制走 `inspect_tool_error` / `verify_state_before_retry` 或 `pause` 等待人工确认。

### 2.3 Guardrails 与非信任工具输出边界
- **成熟项目做法**：
  - `openai/openai-agents-python` (`src/agents/guardrail.py`) 与 `microsoft/semantic-kernel` 的 Filter Pipeline 将安全护栏作为内核一等公民，明确隔离**用户/系统控制面**与**外部工具数据面**，防止网页、外部 API 或 MCP 返回内容劫持 Agent 指令。
- **Qling 现状与差距**：
  - `src/guard/content-filter.ts` 仅含英文注入规则，缺少中文提示注入和角色/工具调用标签伪造检测；且 `tool-orchestrator.ts:886` 仅在显式开启 `guardConfig.content_filter.enabled` 时才运行，默认情况下外部工具输出完全无数据面边界保护。
- **Qling 5.0 落地决策**：
  - 扩充 `src/guard/content-filter.ts`，统一中英文提示注入 + 角色伪造检测，并新增无损边界保护函数 `annotateUntrustedToolOutput`；
  - 对默认外部数据源工具（`web_fetch`、`url_fetch`、`deepseek_fetch`、`deepseek_search`、`web_search`、`browser_fetch`、`browser_act`、`mcp__*`）在 `tool-orchestrator.ts` 中默认执行轻量注入扫描并打标 `untrusted: true` + `meta.injectionDetected` 告警（保持严格阻断模式与既有 `guardConfig` 完全兼容）。

### 2.4 多类型结果验证与有界自修复
- **成熟项目做法**：
  - `cline/cline` 与 `OpenHands/software-agent-sdk` 强调"可验证完成"，不仅依赖命令行单测，也对文件产物、格式完整性进行确定性断言。
- **Qling 现状与差距**：
  - `src/execution/verification-loop.ts` 对代码仓库测试支持极强，但对非代码交付物（JSON/Markdown/配置文件）缺乏统一的确定性验证器。
- **Qling 5.0 落地决策**：
  - 在 `src/execution/verification-loop.ts` 新增纯函数 `verifyDeliverableArtifact(filePath, options)`：支持文件存在性、非空性、JSON 解析校验、Markdown 标题/必需关键词校验，并输出结构化 `ArtifactVerificationResult` 供运行循环与评测体系复用。

### 2.5 多 Agent 协作架构理性评估（避免过度工程）
- **对比结论**：
  - `microsoft/autogen` 与 `RooCodeInc/Roo-Code` 展示了多 Agent 在"角色隔离"和"并行只读调研"上的价值，但也同时暴露了状态同步、token 翻倍、错误归因困难等代价。
  - **Qling 现有能力评估**：Qling 已经具备 `src/agent/subtask.ts`、`src/agent/subtask-parallel.ts`、`src/agents/ownership.ts`（路径所有权防冲突）和 `eval-multi-agent.mjs`（冲突检测通过）。
  - **结论**：**本轮不引入重型多 Agent 编排器或消息总线**，坚持"单 Agent 主控 + 有界/所有权隔离 Subtask 按需并行"的轻量实用路线，把工程重心投入到决定 90% 真实任务成功率的**工具执行契约、副作用安全恢复、注入防线与确定性验证评测**上。

---

## 3. 可直接转化为 Qling Core 5.0 增量任务的清单

1. **T1 — 工具运行时 JSON Schema 校验引擎升级与默认启用**（`src/pipeline/consistency-checker.ts`, `src/agent/tool-orchestrator.ts`）
2. **T2 — 标准化 `ToolResult` 副作用包络与 `unknown_outcome` 运行时记录**（`src/types.ts`, `src/agent/tool-orchestrator.ts`）
3. **T3 — 副作用安全恢复护栏（禁止非幂等未知结果盲目重放）**（`src/execution/recovery-strategy-planner.ts`, `src/execution/recovery-controller.ts`, `src/execution/types.ts`）
4. **T4 — 外部工具输出非信任数据面边界与中英文提示注入防御**（`src/guard/content-filter.ts`, `src/agent/tool-orchestrator.ts`）
5. **T5 — 多类型产物确定性验证器**（`src/execution/verification-loop.ts`）
6. **T6 — Core 5.0 10 维能力与对抗场景自动化评测套件**（`tests/unit/agent-core-5.test.mjs`, `scripts/eval-core-5.mjs`, `package.json`）
