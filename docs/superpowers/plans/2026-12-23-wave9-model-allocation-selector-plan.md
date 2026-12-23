# Wave 9 实现与验证计划

1. **后端能力注册表与死代码清理**（`src/providers/presets.ts`, `src/providers/model-retry.ts`, `src/agents/swarm-router.ts`）：
   - 新增 `ModelCapabilities`、`ModelTier`、`inferModelTier`、`resolveModelCapabilities`。
   - 清理 `model-retry.ts` 尾部不可达死代码。
   - 修复 `SwarmOrchestrator.planAndAssign` 分配时不递增 `activeTasks` 的 bug。
2. **跨厂商安全切换与角色分配**（`src/agent/provider-session-controller.ts`, `src/config.ts`）：
   - 新增 `sanitizeMessagesForModelHandoff` 并接入 `applyLlmSessionForHost`，切换厂商/模型时清 `stickyModel` 与 `lockedTemporalTier`。
   - 在 `src/config.ts` 新增可选 `ModelRoleConfig`（`planner` / `fast` / `fallback`）与 `resolveRoleModel(config, role)`（支持 `QLING_LLM_PLANNER_MODEL` / `QLING_LLM_FAST_MODEL` / `QLING_LLM_FALLBACK_MODEL`）。
3. **Desktop 协议与快照下发**（`src/desktop/protocol.ts`, `src/desktop/env-settings.ts`）：
   - 新增 `DesktopModelEntry` 并在 `DesktopProviderPresetSummary` 下发 `modelEntries`。
4. **Desktop 可搜索模型选择器与修复 B1/B2/B3/B5**（`desktop/src/components/Composer.tsx`, `desktop/src/components/SettingsCenter.tsx`, `desktop/src/styles/app.css`）：
   - 替换原生 `<select>` 为 Stitch 风格可搜索、按提供商分组、带就绪圆点与能力徽章（`128k` / `推理` / `视觉` / `fast`）的弹层选择器（保留未配凭证防误点与一键跳转设置）。
   - 修复 `presetId::model` 键冲突、`[]` 误全显示、`slice(0,4)` vs `slice(0,5)`。
   - 在 `SettingsCenter.tsx` 增加「模型角色分配」卡片（`planner` / `fast` / `fallback`）。
5. **永久不变量测试 & 真机视觉验证**：
   - 新增 `tests/unit/model-allocation-wave9.test.mjs`。
   - 更新/补充 `desktop/src/components/Composer.test.tsx`。
   - 全量构建、`dep-layers`、Vitest、后端单测与 Playwright 实拍检查。
   - 提交并推送至 `origin/main`。
