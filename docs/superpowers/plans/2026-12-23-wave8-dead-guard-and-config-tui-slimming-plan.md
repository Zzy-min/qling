# Wave 8 实现与验证计划

1. 删除 `src/agent/run-efficiency.ts`、`src/agent/loop-tool-batch.ts`、`src/agent/tool-orchestrator.ts` 与 `tests/unit/run-efficiency.test.mjs` 中的 `isActionBlocked` / `blockedActionFingerprints` / `EFFICIENCY_ACTION_BLOCKED`。
2. 精简 `src/config.ts`：统一标量解析器到 `parseEnvValue` 并修复显式 `--file-cache-dir` 被静默覆盖的 bug。
3. 修复 `src/tui/fullscreen.ts` 切换主题时正文缓存不失效的 bug。
4. 修复 `src/daemon.ts` `heartbeatRunner.start()` TDZ 顺序风险，收敛 `src/cli-main.ts` 重复样板。
5. 去重 `src/context-compactor.ts` 中的工具参数解析逻辑。
6. 新增 `tests/unit/slimming-invariants-wave8.test.mjs` 固化全部 Wave 8 不变量。
7. 跑全量 `npm run desktop:build`、`node scripts/dep-layers.mjs --strict --strict-cycles`、`npm run desktop:test` 及相关后端单测，提交推送至 `origin/main`。
