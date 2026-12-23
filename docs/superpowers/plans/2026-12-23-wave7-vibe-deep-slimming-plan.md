# Wave 7 实现与验证计划

1. 交叉核验 `vibe-out-1.md` / `vibe-out-3.md` 每个待删符号在 `src/`、`desktop/src/`、`ee/`、`tests/` 的真实引用。
2. 清理 `src/session/outcome-evidence.ts`、`src/context-compactor.ts`、`src/agent/run-efficiency.ts`、`src/agent/tool-orchestrator.ts` 零调用死代码与 2 个真实 bug。
3. 导出 `DEFAULT_STATE_DIR` 与 `resolveDaemonPort`，清理 `src/config.ts`、`src/daemon.ts`、`src/cli-main.ts`、`src/tui/fullscreen.ts` 及 4 个 `QLING_DAEMON_PORT` 调用点。
4. 删除无引用临时脚本 `scripts/check_image.ps1`、`scripts/copy_image.ps1`。
5. 新增 `tests/unit/slimming-invariants-wave7.test.mjs` 固化回归与边界不变量。
6. 执行全量 `npm run desktop:build`、`node scripts/dep-layers.mjs --strict --strict-cycles`、`npm run desktop:test` 及相关后端单元测试。
7. 记录 `git diff --shortstat`、显式提交并推送 `origin/main`。
