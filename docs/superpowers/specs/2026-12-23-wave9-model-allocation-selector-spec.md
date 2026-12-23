# Wave 9 — 对标 `pi-ai` / `OpenCode` / `Claude Code` / `Roo Code` 的模型能力注册表、角色分配、安全切换与可搜索选择器规格

## 1. 开源标杆对标总结

| 维度 | `pi-ai` / `OpenCode` / `Claude Code` / `Roo Code` | Qling 改造前（Vibe 实锤） | Qling Wave 9 改造后 |
| --- | --- | --- | --- |
| **统一能力元数据** | 单一模型注册表包含 `contextWindow` / `tools` / `vision` / `reasoning` / `tier` | `KNOWN_MODEL_WINDOWS` 未下发至桌面 UI；4 套表（`KNOWN_MODEL_WINDOWS`/`RETIRED_MODELS`/`modelsByProvider`/`PRESET_MAP`）互相冲突 | `src/providers/presets.ts` 导出统一 `ModelCapabilities` 与 `resolveModelCapabilities(provider, model)`，后端算完直接随 `DesktopProviderPresetSummary.modelEntries` 下发 |
| **跨厂商安全切换** | 切换提供商时剥离对方不兼容的思考/推理块（`reasoning_content` / `thinking`） | `applyLlmSessionForHost` 原样回放旧厂商 `reasoning_content`，且未清 `stickyModel` / `lockedTemporalTier` | 新增纯函数 `sanitizeMessagesForModelHandoff` 并在 `applyLlmSessionForHost` 自动执行；同时清空 `stickyModel` 与 `lockedTemporalTier` |
| **角色分配与降级** | `Claude Code opusplan` / `Roo Code` 按 `planner` / `fast` / `fallback` 分配模型 | 仅散落环境变量，无结构化角色配置；`model-retry.ts` 尾部有死代码 | 在 `config.ts` 增加可选 `llm.roles` 与 `resolveRoleModel(config, role)`；`SettingsCenter` 增加角色分配卡片 |
| **桌面模型选择器** | 可搜索、按提供商分组、真实就绪圆点、能力徽章（`128k` / `视觉` / `推理`）、档位胶囊、未配凭证防误点 | 原生 `<select>` 无搜索、无分组、无徽章；`presetId::model` 与 `provider::model` 键冲突；`[]` 被当全显示；`slice(0,4)` vs `slice(0,5)` | 替换为 Stitch 风格可搜索 `ModelPickerPopover`（`data-testid="model-selector-trigger"` / `model-selector-popover"`），统一使用 `presetId::model` 键 |
| **多代理路由并发** | 分配节点时实时递增负载 | `SwarmOrchestrator.planAndAssign` 从不递增 `activeTasks` | 分配时按波次计数，防止单代理过载 |

## 2. 本轮边界（零功能删减）
- 100% 向后兼容既有 `.env`、`qling.config.*`、`src/index.ts`、`package.json` 导出。
- 保持 `dep-layers.mjs --strict --strict-cycles`（0 违规 / 0 环）与 `desktop/src/styles/*.css < 4,700` 行护栏。
