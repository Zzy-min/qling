# Qling Agent Core 5.0 — 增量实施计划（Plan）

- **日期**：2026-11-19
- **对应规格**：`docs/superpowers/specs/2026-11-19-qling-agent-core-5-design.md`

## 实施步骤

1. **Step 1 — 类型与校验基础层**
   - 修改 `src/types.ts`：为 `ToolResult` 增加可选字段 `sideEffectStatus`、`retryable`、`untrusted`。
   - 修改 `src/execution/types.ts`：新增 `RecoverySideEffectContext` 接口。
   - 升级 `src/pipeline/consistency-checker.ts`：完整支持 `paramSchema` 与 JSON Schema `parameters`（含 `required`、`type`、`enum`、`minLength`/`maxLength`、`minimum`/`maximum`、`pattern`）。

2. **Step 2 — 副作用安全恢复与多类型产物验证**
   - 修改 `src/execution/recovery-strategy-planner.ts`：新增 `isUnsafeToBlindRetry` 与 `next(..., sideEffectContext?)` 过滤逻辑。
   - 修改 `src/execution/recovery-controller.ts`：`recordFailure` 支持 `sideEffectContext`，外部非幂等未知结果强制 `pause`（`unsafe_unknown_side_effect`），本地/进程未知结果禁止盲目重试。
   - 修改 `src/execution/verification-loop.ts`：新增 `verifyDeliverableArtifact` 多类型产物确定性校验器。

3. **Step 3 — 外部工具数据面边界与工具编排收口**
   - 升级 `src/guard/content-filter.ts`：补充中文提示注入与角色/标签伪造检测，新增 `isUntrustedExternalTool` 与 `inspectUntrustedToolOutput`。
   - 升级 `src/agent/tool-orchestrator.ts`：
     - 默认启用 `checkToolConsistency`（支持 `QLING_FEATURES_TOOL_SCHEMA_VALIDATION=false` 关闭）；
     - 新增并调用 `classifyToolResultEnvelope`，填充 `sideEffectStatus` / `retryable` 并向 `recordRuntimeTool` 写入 `unknown_outcome`；
     - 对外部工具输出自动执行 `inspectUntrustedToolOutput` 标注 `untrusted` 与注入隔离警示。

4. **Step 4 — 测试与 Core 5.0 10 维评测基准**
   - 新建 `tests/unit/agent-core-5.test.mjs` 验证所有新增行为与向后兼容性。
   - 新建 `scripts/eval-core-5.mjs` 并在 `package.json` 注册 `eval:core-5`。

5. **Step 5 — 全量新鲜验证与最终交付报告**
   - 执行 `npm run build`、`npm run dep:layers`、`node --test tests/unit/agent-core-5.test.mjs`、`npm run eval:core-5`，并全量复跑所有基线 `scripts/eval-*.mjs` 确认零回归。
   - 输出最终交付报告 `docs/superpowers/reviews/2026-11-19-qling-agent-core-5-delivery-report.md`。
