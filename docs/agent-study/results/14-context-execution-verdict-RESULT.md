# 14 context-execution-verdict 三轴 RESULT

- 仓库 `C:\Users\Lenovo\projects\qling`，分支 `codex/first-run-auth`，HEAD `ed75f65`
- 日期 2026-11-15
- 执行者：DSH lead agent（本轮直接实现，未派子 agent）
- 详细报告：`docs/agent-study/reports/2026-11-15-round4.md`

## 改动文件

| 文件 | 轴 | 是否混改（用户原有未提交改动） |
|---|---|---|
| src/context-tool-hygiene.ts | 上下文 | 否（本轮新增） |
| src/context-compactor.ts | 上下文 | 否（本轮新增） |
| src/agent/tool-orchestrator.ts | 上下文 | 否（本轮新增） |
| src/agent/main-loop.ts | 上下文 / 结果判定 | **是**（原本就是用户未提交的修改） |
| src/agent-loop.ts | 上下文 | **是** |
| src/commands/compact.ts | 上下文 | 否 |
| src/session/compact-args.ts | 上下文 | 否 |
| src/execution/recovery-strategy-planner.ts | 执行流程 | 否 |
| src/execution/recovery-controller.ts | 执行流程 | 否 |
| src/session/outcome-evidence.ts | 结果判定 | **是** |

新增测试：`context-tool-hygiene-v2`、`context-compactor-ledger`、`result-judgment-v2`。
修订测试：`execution-recovery`、`verification-loop`、`compact-args`。

## 各条说明

1. **工具结果错误优先**：`preferTail` 把失败输出的预算重心移到尾部（头部只留 `min(240, 10%)`）。
   `prepareToolResultContent` 见到 `is_error: true` 自动开启，不依赖调用方传参。
2. **路径感知预算**：`resolveToolResultBudgetForPath` 源码 ×1.5 / 数据 ×0.75 / 日志与构建产物 ×0.5
   （下限 1200）。构建产物目录**先于扩展名**判断，`dist/agent-loop.js` 不会被当成源码。
3. **过期观察折叠**：`supersedeStaleObservations` 只折叠只读观察工具，幂等；
   `QLING_OBSERVATION_SUPERSEDE=0` 可关。
4. **确定性事实台账**：`buildFactLedger` / `formatFactLedger`，压缩后作为合成消息注入，
   抽取"改过哪些文件 / 各命令最新判定 / 反复失败 / 仍生效的状态块"，不经模型改写。
5. **增量摘要**：已有 `【会话记忆摘要` 会前置进新的 summaryBody，避免每轮从零重写。
6. **预算化保留窗口**：`resolveRecentKeepByBudget` + `compactToBudget`（`QLING_COMPACT_RECENT_RATIO`
   默认 0.3）；`QLING_COMPACT_RECENT_KEEP` 显式设置时仍优先。`/compact` 输出新增前后 token 估计。
7. **模型切换重置压缩熔断**：`refreshCompactor()` 重建后 `resetBreaker()`。
8. **恢复策略按指纹排除**：`noteIneffective(fingerprint, strategy)`；同指纹还有新策略时继续换招，
   候选耗尽才暂停。
9. **策略预算语义修正**：`>=` 改 `>`，第 N 次失败仍给出第 N 条策略。
10. **上下文耗尽走压缩**：独立分支，压缩策略只触发一次，用尽后给 `context_compaction_exhausted`。
11. **证据分级**：`evidenceTier` = deterministic / filesystem / observation / self_report / none，
    写进 summary。
12. **诚实阻塞**：`isHonestBlockedReport` 要求"阻塞陈述 + 具体原因或已完成部分"，且无伪造声明 /
    早停话术；命中后 `honestBlocked: true`。
13. **自检循环熔断**：`remediationRounds` 第 3 轮起提示语升级为 A/B 二选一（`final="true"`）。

## 顺带修掉的两个真实 bug

- `/\b(?:…|error:)\b/` 中 `error:` 因 `\b` 永远不匹配，导致 `error TS2304: …` 全被判 `unknown`，
  压缩台账的"反复失败"恒为空。改为 `textLooksLikeFailure()`。
- `toolResultVerdict` 只在 JSON 分支做文本判定，纯文本工具结果一律 `unknown`；现在两分支共用判定。

## 第二轮追加（goal round 2）

第一轮解决了"语义不对"，第二轮解决"**闭环没闭上**"——几个改动只算出了结论，没接到决策上。

| 文件 | 轴 | 追加内容 |
|---|---|---|
| src/context-compactor.ts | 上下文 | `compactToBudget` 压缩后回验 token，超水位缩窗重试一次；返回 before/afterTokens |
| src/context-report.ts | 上下文 | `/context` 新增本地 token 估计 / 阈值 / 压力百分比 |
| src/agent/main-loop.ts | 上下文 / 结果判定 | 压缩日志带 token 降幅；诚实阻塞走独立终态文案；`evidenceTier` 进 `result_evaluated` 事件与返回值 |
| src/agent/decision-engine.ts | 执行流程 | `analyzeStallAndStrategyShift` 接入 `attemptedTools`，剔除已试过的替代工具 |

14. **压缩后回验**：`compactToBudget` 不再只"猜"窗口。压缩后实际再估一次 token，若仍高于
    水位线（默认阈值 85%，`QLING_COMPACT_VERIFY_RATIO` 可调）就用更小的窗口重试一次；
    只在确实更小时采用，避免反复调用模型。
15. **`/context` 显示压缩压力**：`本地 token 估计  12,340 / 14,500（85%）`，≥100% 追加
    "下一轮将自动压缩"。旧版只有字符占用，用户看不出离压缩还有多远。
16. **诚实阻塞独立终态**：`honestBlocked` 上一轮只算不用。现在终态文案区分
    `任务受阻 (status)，已暂停。` + 下一步动作，而不是笼统的 `任务未完成`。
17. **停滞建议去重**：已试过的替代工具不再推荐；全部试过时改为"不要再更换工具，改为缩小问题范围"，
    打破"建议 → 照做 → 再建议"的空转。

新增测试：`stall-strategy-dedupe.test.mjs`（4 例）、`compaction-verify-budget.test.mjs`（3 例）。

## 第三轮追加（goal round 3）

前两轮修"语义"和"闭环"，第三轮修**重复劳动**。

| 文件 | 轴 | 追加内容 |
|---|---|---|
| src/context-tool-hygiene.ts | 上下文 | `observationKey` 识别幂等 bash 命令，重复执行结果可折叠 |
| src/session/goal-controller.ts | 执行流程 | `buildContinuationPrompt` 按 `stallStreak` 三档升级 |

18. **bash 幂等命令折叠**：白名单前缀（`git status/diff/log/show/...`、`ls/cat/head/tail/wc`、
    版本探测、`which/where/echo`）+ 黑名单片段（写盘/联网/git 写操作/重定向）+ cwd 区分。
    `npm test` / `npx tsc` / `node build.js` **绝不折叠**——测试从 FAIL 变 PASS 是最重要的
    状态变化，折叠它等于抹掉"修好了"这个事实。
19. **目标停滞提示升级阶梯**：同一 gap 第 2 轮 → "不要重复上一轮的动作，换一条具体路径"；
    第 3 轮起 → 结构化三步（复述缺口 / 列出已尝试并排除 / 选未尝试路径），并要求给出
    具体阻塞原因而非再次声称"继续推进"。早停话术检测优先级仍高于阶梯；gap 变化时阶梯重置。

新增测试：`bash-observation-fold.test.mjs`（5 例）、`goal-stall-escalation.test.mjs`（3 例）。
修订测试：`goal-stall-failsafe.test.mjs` 第 2 轮提示断言。

## 第四轮追加（goal round 4）

前三轮把三轴各自做深，第四轮做**合流**：让上下文层的确定性事实去约束结果判定。

| 文件 | 轴 | 追加内容 |
|---|---|---|
| src/context-compactor.ts | 上下文 | 导出 `unresolvedVerifications(ledger)` |
| src/session/outcome-evidence.ts | 结果判定 | 新增 `unresolvedVerifications` 输入；`honestBlocked` 放行收尾；补"仍然失败"识别 |
| src/execution/verification-loop.ts | 执行流程 | `recover` 分支也返回 `commandEvidence` |
| src/agent/main-loop.ts | 结果判定 | 每轮把台账未通过验证传给判定器；诚实阻塞返回 `paused` |

20. **台账反哺判定**：`latestVerificationVerdict` 只看最近一次验证，于是
    `npm test` 红过、之后只跑 `npx tsc` 通过，模型就能宣称"测试通过"。
    台账按命令分别记录各自最后一次结果，`unmetCriteria` 因此能**指名到具体命令**，
    自检提示语直接告诉模型该重跑哪一条。
21. **失败验证命令进证据链**：`verification-loop` 的 `recover` 分支此前不返回
    `commandEvidence`，失败的验证命令根本没进 `toolEvidenceItems`。现已补齐。
    注意只补 `command`/`exitCode`，不补 `isVerification`——后者会改变判定器对失败计数的语义。
22. **诚实阻塞成为真终态**：`honestBlocked` 时 `allowFinish = true`，但
    `completionStatus` 仍是 `incomplete`/`partially_completed`、`verified` 仍是 `false`；
    `main-loop` 据此返回 `status: "paused"`。诚实报告不再被反复催问。
23. **补"仍然失败"识别**：`hasHonestPartialOrBlockedReport` 原先不认识
    "仍然失败/仍然报错/依旧失败/still fails"，导致最该放行的写法被第 20 条新规则判成未完成。

新增测试：`ledger-premature-finish.test.mjs`（9 例）。
修订测试：`main-loop.test.mjs`「repeated actions」、`reasoning-production-paths.test.mjs`「explanation, QA…」。

## 第五轮追加（goal round 5）——直接读 Grok Build 源码

前四轮的 Grok 依据来自 `docs/agent-study` 的二手调研报告。本轮克隆真实源码
（`https://github.com/xai-org/grok-build`，Apache 2.0）逐行核对，修掉三处真实差距。

| 文件 | 轴 | 追加内容 |
|---|---|---|
| src/session/premature-stop.ts | 结果判定 | `check_back_later` 两段式 you/your 过滤；`stopping_here` 结尾集合放宽；导出 `isUserPronoun` |
| src/session/goal-controller.ts | 执行流程 | `gapFingerprint` 排序去重，顺序/重复不再产生新缺口 |

24. **`check_back_later` 后置过滤**：`"I will check back when your build finishes."`
    原来被误判为模型放弃，实际是在等用户。按 Grok 的两段式（宽匹配 + `is_user_pronoun`）
    实现，`yours`/`youthful` 不算用户代词。
25. **`stopping_here` 结尾集合**：补齐 `,` `;` ` for ` ` —` ` -` ` until` ` pending`
    ` since` ` because` 与"非字母边界"，让 `"Stopping here, will come back later."`、
    `"Paused here; review needed."` 命中；`"Stopping hereafter"` 仍拒绝。
26. **`gapFingerprint` 排序去重**：Grok 注释点明"指纹不稳定 → 停滞守卫永远不触发"。
    原来只去数字/空白，同一组证据换顺序或重复就是新缺口，连续 N 轮永远数不到。

不移植：`stop_gate.rs`（turn-end hook 闸门 + 后台任务/子代理/cron 快照），
qling 无等价 hook 事件模型。

新增测试：`premature-stop-grok-parity.test.mjs`（6 例）、`gap-fingerprint-grok-parity.test.mjs`（7 例）。

## 第六轮追加（goal round 6）——goal_tracker / compaction_utils 精读

| 文件 | 轴 | 追加内容 |
|---|---|---|
| src/context-compactor.ts | 上下文 | `resolveRecentKeepByBudget` 窗口边界回溯到 owning assistant |

27. **压缩窗口不以 tool 结果开头**：对齐 Grok `fit_conversation_to_budget` 的
    `while matches!(body.get(start), Some(ToolResult)) { start += 1 }`。
    qling 原来只算条数，实测 `budget=1200` 时窗口从 `c2` 开始，而声明它的
    assistant 消息已被丢弃 → 孤立的 tool result → OpenAI 兼容接口 400。
    现在向前回溯到声明者；真孤儿历史保持原样交给 `validateCompactedHistory` 报错。

逐项核对后确认**已对齐、无需改动**的：`GoalPauseReason` 6 种暂停语义（`BackOff` ≈ `paused_budget`）、
`is_paused()` 谓词、`MIN_SUMMARY_SEED_CHARS = 500`（qling `minSummaryChars` 默认值完全一致）、
`validate_compacted_history`（qling 更严，额外拒"缺失 tool result"）。

不移植：`build_compacted_history`（agent message anchor / images / project instructions
的装配顺序是 Grok 特有架构）。

新增测试：`compaction-window-boundary.test.mjs`（5 例）。

## 验收

- `npx tsc --noEmit`：exit 0
- `npx tsc`：exit 0
- `node --experimental-test-module-mocks --test "tests/unit/**/*.test.mjs"`：
  tests 1984 / pass 1981 / fail 1 / skipped 2
- 唯一失败 `SWE-bench source candidate excludes observed QDP probes without broad test prefixes`
  为既有失败：`git stash` 暂存本轮全部改动后重跑同样失败，`git stash pop` 已完整恢复。

## 行为变化（需用户知悉）

- 恢复控制器在同一失败指纹下会**多试几种策略**才暂停（以前第二次同指纹无进展就停）。
  想恢复旧行为可把 `strategyAttemptLimit` 调到 2。
- `/compact` 不带参数时保留条数不再固定 6，而是按 token 预算推导。
- `parseCompactArgs` 返回值新增 `explicitKeep` 字段（默认 `false`）。
- 自检提示语在第 3 轮起措辞改变（更强制、二选一）。
- 压缩在结果仍超水位时会**多调用一次模型**（缩窗重试）。不希望有这次额外调用可把
  `QLING_COMPACT_VERIFY_RATIO` 设为 `0.95` 让重试几乎不触发。
- 诚实阻塞的终态文案从"任务未完成"改为"任务受阻"，并附带下一步动作提示。
- `analyzeStallAndStrategyShift` 的 `alternativeTools` 现在只返回**未尝试过**的工具；
  调用方若依赖"总是返回完整建议集"需要适配（仓库内唯一调用点已同步）。
- 目标 continuation 提示在第 2 轮起措辞改变（升级为"换一条具体路径"）。
- 幂等 bash 命令（`git status` 等）的重复输出会被折叠为占位；`npm test` 等不受影响。
- **完成声明会被更严格地质询**：如果台账里还有某条验证命令最后一次是失败，
  "全部完成"会被追问一次（多一次模型调用），提示语会指名该命令。
- **诚实阻塞现在返回 `paused` 而不是 `succeeded`**：文本仍是"任务受阻 …"，
  `completionStatus` 仍是 `incomplete`。依赖 `status === "succeeded"` 判断"用户可继续"的
  上层代码应改为同时接受 `paused` + `honestBlocked === true`。
- `ResultEvaluationInput` 新增可选字段 `unresolvedVerifications`；不传时行为完全不变。
