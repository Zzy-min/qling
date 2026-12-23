# Wave 8 — 彻底删除 `isActionBlocked()` 矛盾项、配置解析统一与 TUI 缓存修复规格

## 1. 目标与边界
- **用户明确决策**：彻底删除 `isActionBlocked()` / `blockedActionFingerprints` / `EFFICIENCY_ACTION_BLOCKED` 矛盾项（写黑名单但硬编码 `return false` 的死路径）。
- **零功能破坏**：不改变 CLI / Desktop / Guard / ApprovalGate 任何正常行为，不新增临时兼容层。

## 2. 改动清单
1. **移除 `isActionBlocked()` 矛盾项**：
   - `src/agent/run-efficiency.ts`：删除 `RecoveryEpisode.blockedActionFingerprints`、类字段及全部 5 处 `.add()`/`.clear()` 与 `isActionBlocked()` 方法。
   - `src/agent/loop-tool-batch.ts`：删除不可达的 `EFFICIENCY_ACTION_BLOCKED` preflight 循环（及无用导入）。
   - `src/agent/tool-orchestrator.ts`：移除 `EFFICIENCY_ACTION_BLOCKED` 判断。
   - `tests/unit/run-efficiency.test.mjs`：清理仅针对已删 `isActionBlocked()` 的死断言，保留失败计数与新证据恢复断言。
2. **配置瘦身与 `--file-cache-dir` 修复**（`src/config.ts`）：
   - 删除重复标量解析器 `parseBoolean`、`parseNumber`、`parseStringArray`，统一复用 `parseEnvValue`。
   - 修复 `normalizeRuntimeRoots` 使用原始 `startsWith` 覆盖显式 `--file-cache-dir` / `QLING_FILE_CACHE_DIR` 的 bug，改为段感知（Windows 大小写无关）`path.relative` 判定且保留显式自定义目录。
3. **修复 TUI `/theme` 正文缓存不失效 bug**（`src/tui/fullscreen.ts`）：
   - 追踪 `lastThemeId`，在 `updateChrome()` 与 `render()` 检测主题变更并清空 `entryRenderCache` / `prefixCacheByWidth` / `bodyCacheByWidth` / `streamBlockCache` 与 `previous`。
4. **Daemon TDZ 修复 & `cli-main.ts` 样板收敛**：
   - `src/daemon.ts`：将 `heartbeatRunner?.start()` 移至 `const missionScheduler = ...` 之后。
   - `src/cli-main.ts`：合并 4 个 `normalize*Subcommand` 为统一 `normalizeSubcommand`，提取 `sourceLabel()` 消除 6 处重复拼接。
5. **`context-compactor.ts` 工具参数提取去重**：
   - `getModifiedFilesFromHistory` / `skeletonizeMessages` 统一复用 `parseCallArgs` / `callPathArgument` 与 `MUTATION_TOOL_NAMES`。
6. **永久不变量测试**：新增 `tests/unit/slimming-invariants-wave8.test.mjs`。
