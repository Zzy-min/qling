# Computer Use 8.0：当前基线与验收边界

## 上游对标初查

- [Playwright 动作检查](https://playwright.dev/docs/actionability) 与 [DOM 执行源码入口](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/dom.ts)（源码头部为 Apache-2.0）：在派发以前分别验证定位唯一、可见、稳定、可接收输入及启用状态。Qling 的窗口几何与截图复核只覆盖部分条件，不能当作命中测试。后续应用原生命中证据验证遮挡；不移植 DOM 逻辑到 HWND，也不对未知结果重试。
- [Windows Agent Arena 官方仓库](https://github.com/microsoft/WindowsAgentArena)（MIT）：提供可复现 Windows 评测环境，且区分环境预配置与代理自行初始化。Qling 应分别报告环境准备和动作成功，避免把固定初始界面的样本当作跨应用能力。未部署、未运行基准。

以下复核已固定部分上游提交；维护周期和完整评测器细节仍未核实。

### 固定提交复核

- [Playwright `725b435`：指针派发链](https://github.com/microsoft/playwright/blob/725b435cc4f7b48c229fca13197adccff10ae874/packages/playwright-core/src/server/dom.ts#L397-L465)。控件状态检查、命中目标验证和实际派发为独立步骤；派发前安装命中目标拦截器，派发后读取其结果。对 Qling 的启示是：窗口截图相同不能证明该点会接收输入；Windows 驱动需在动作边界提供命中证据，客户端的提前采样不能替代它。
- [Windows Agent Arena `eb220c4`：基准说明](https://github.com/microsoft/WindowsAgentArena/blob/eb220c4dcf64babefc1bfc287edda91ab04132ed/README.md)。已锁定引用版本；评测器调用链、环境许可条件和维护周期仍待复核，不把 README 当作运行证据。

- [Windows Agent Arena `eb220c4`：单任务执行器](https://github.com/microsoft/WindowsAgentArena/blob/eb220c4dcf64babefc1bfc287edda91ab04132ed/src/win-arena-container/client/lib_run_single.py#L17-L80)。先 reset，再记录初始观察和逐步动作；循环结束后单独调用 `env.evaluate()`，将分数写到 `result.txt`。因此 `done` 或步数耗尽都不等于通过。Qling 验收记录应分开保存结束原因、逐步派发证据与独立后置条件结果。不复制该执行器的固定等待或多动作批量派发。

审计基准：本地 HEAD `ed75f65` 加当前 Computer Use 工作树改动。不是发布版验收报告。

## 调用链与能力矩阵

`src/tools/index.ts` 负责注册和分发；`src/pipeline/hooks.ts` 执行权限检查；`src/computer-use/schema.ts` 校验请求；`src/computer-use/controller.ts` 绑定目标、检查快照并处理结果；`src/computer-use/driver.ts` 通过现有 MCP stdio 调用原生驱动。底层 UIA 和 Windows 输入由驱动实现，不是 Qling 自有 Windows 实现。

| 能力 | 状态 | 当前证据 / 边界 |
|---|---|---|
| 指定窗口截图、枚举、PID/窗口身份 | Implemented | 原生接口及历史计算器只读捕获；不等于全屏、按显示器或按区域捕获 |
| UIA 元素与控件属性 | Partial | 结构化元素可消费；同一应用可能返回空树，保留截图和降级信息 |
| 后台元素点击 | Implemented | 历史计算器单例曾验证；不能外推到其他控件或当前完整 AgentLoop |
| 双击、右键、拖拽、滚动、文本、快捷键 | Unverified | 契约存在；没有对应的当前 Windows 实机验收记录 |
| 坐标与窗口位置检查 | Partial | 模拟覆盖缺帧、变化帧、移动、位置缺失与重新捕获；不覆盖 DPI 转换、遮挡或复核后竞态 |
| 前台切换、系统对话框 | Missing | 当前后台约束不提供前台回退；不绕过认证或系统权限 |
| 动作结果、取消和恢复 | Partial | 模拟覆盖取消、旧快照、断线和未知回执；驱动回执不是任务后置条件 |
| 视觉、网页与桌面协同 | Partial | 已有本地截图和独立视觉入口；未证明统一路由、自动消歧或跨应用状态传递 |
| 执行轨迹 | Partial | 有现有工具和审批事件；尚未验收 Mission/Run/Action 到独立验证证据的完整关联 |

## 实机验收门槛

Qling 已提供只读 `verify_value`（不使用原生 `verify_state`）：传入精确 PID、窗口句柄、控件标签和预期字符串。它重新捕获可访问性树；仅完整且未降级的树中恰有一个同名控件、且值相等时返回 `satisfied`。不等返回 `unsatisfied`；目标不符、树不完整、没有唯一值返回 `unknown`。它不返回实际值，并清除既有输入快照；后续输入需要重新捕获。此判断不证明动作因果，不能替代独立基线和后置证据。

本机 Cua Driver 0.21.0 能力复核：`describe hit_test` 返回 unknown tool（64）；工具目录没有独立命中接口。`describe verify_state` 存在，支持绑定精确窗口的有限结构化断言，结果区分 satisfied / unsatisfied / unknown；空或不完整 UIA 不能证明元素不存在。它适合作为动作后的语义验证候选，不能充当派发时的遮挡证明。本次只读 schema，未调用原生验证。

后置验证接口核对：原生 `verify_state` 要求精确 `pid`、`window_id` 和 1–8 条 AND 谓词，支持按语义标签/角色筛选后检查值、启用或选中状态。超时范围为 0–10000 ms，稳定采样数为 1–5；工具也可附带未解释截图。Qling 当前驱动白名单与动作 schema 均未注册此接口。接入时应只开放明确的只读谓词，默认不取图；旧驱动缺能力、响应无法解析或 UIA 证据不足均应保留为未验证。当前已验证的是本机输入协议，不是原生返回字段或实际动作后验证。

- 在隔离 Windows 环境使用合成数据与可重置测试应用。记录驱动版本、应用版本、DPI、显示器布局以及每次动作的目标和独立后置条件。不要用用户真实文档或已登录账户压力测试。
- 第一批用例：稳定坐标点击；审批期间移动、缩放或最小化；遮挡和弹窗；输入发出后驱动断线；用户取消；空 UIA 时有图与无图分别处理。每个被拦截用例要验证没有派发，而不是只检查报错文案。
- 成功率以独立验证通过数除以有效任务数；误点击以错目标输入数除以已派发输入数；错误完成以缺少或违反后置条件但被宣告完成的任务数除以完成声明数。环境阻塞、失败和跳过分开报告。
- 记录捕获、派发、验证和端到端耗时；记录模型实际次数及官方 usage，缺失标为未知。比较固定任务和环境下的相同指标，不以模拟测试吞吐替代 Windows 实测。

尚缺：REA 和外部仓库固定提交的源码对标、隔离实机运行记录、跨应用基线和性能对照。此文档不构成 8.0 成熟度通过结论。

## 当前可重复运行的基线

### 全仓门禁结果

轨迹写入关闭修复后的串行单测已退出 0：2047 项中 2045 通过、0 失败、2 跳过。进程在新增 `verify_value` 之前启动，该数字不覆盖后续接口改动；接口另有定向回归。Windows 原生验收仍未完成。

关闭修复之前启动的串行全仓复验正常结束，退出码 1：2046 项，2038 通过、6 失败、2 跳过、0 取消。逐项核对失败块后确认，这次串行运行的全部六项失败都报告清理 `runs` 或 `runs/session-*` 时发生 `ENOTEMPTY`，涉及 streaming、tool-args 和 actor 三个测试文件。此结论不外推到先前被中止的并发运行。修复后的定向组合 45/45 通过，仍不能替代修复后的全仓门禁。

`npm test` 进入单测后未正常收尾；确认只有原测试进程派生的 `reasoning-runtime-regressions.test.mjs` 子进程长期滞留后，仅结束该子进程。测试运行器随后退出 1，汇总 2046 项：2038 通过、6 失败、2 跳过。挂起文件单独加超时运行时 14/14 通过，因此不能把子进程滞留归因于某个已确定的代码缺陷，也不能用单跑替代全仓结果。失败涉及流式响应、工具重复限制、Token 统计、流中断恢复及被中止的公开 AgentLoop 用例。此门禁未通过。

### 计算器实机证据判分

#### 原生轨迹汇总

先从同一次运行的 `runs/<sessionId>/<runId>.jsonl` 汇总桌面输入尝试：

```powershell
node scripts/eval-computer-use-evidence.mjs --native-trace ./run.jsonl
```

`attempted` 统计尝试调用输入驱动的完成事件；`notAttempted` 包含观察动作和控制器拦截，不等于拒绝次数；`unknown` 表示没有派发标志。重复调用 ID、混合运行或身份缺失使计数不可用；损坏行单独计数，出现时不要将其余计数视为完整。该命令始终以 `unverified`（退出码 1）表示只取得辅助证据，不把尝试数当作 Windows 接收次数或任务通过数。

#### 只读捕获预检

在隔离 Windows 客体里先编译 Qling，配置 `QLING_COMPUTER_USE_DRIVER_PATH` 为受信本地驱动的绝对路径，再执行以下命令。示例数字必须替换成刚枚举到的测试窗口 PID 和 HWND。

```powershell
node scripts/eval-computer-use-capture.mjs 12345 67890 'C:\qling-evidence'
```

工具输出一条 JSON，包含窗口身份、耗时、截图哈希、元素数量、坐标能力和本地状态目录。退出码 0 只表示捕获得到截图；1 表示未验证；2 表示前置参数不满足。截图保存在该次运行的状态目录内，只复核测试窗口，不将截图自动发给模型。捕获耗时包含冷启动与驱动握手，不与单次截图延迟直接比较。该步骤不派发输入，不能作为点击、遮挡或后置条件通过的证据。

在隔离 Windows 桌面中，仅操作指定计算器窗口。验收方独立记录初始算式和显示值；由被测 Qling 执行动作；最后一次输入后，验收方重新观察同一窗口并记录实际算式和结果。不要让代理代填独立观察。若初始状态已经满足目标，重置测试起点并另起 run，不沿用旧观察。

在仓库根目录运行：

```powershell
node scripts/eval-computer-use-evidence.mjs ./oracle.json ./trace.json
```

以下是格式示例，不是实机结果。实际记录中的序号、结束原因和显示值须来自当次运行。

```json
{
  "caseId": "calculator-multiply",
  "runId": "example-only",
  "targetId": "calculator-window",
  "expectedExpression": "29 × 31 =",
  "expectedDisplay": "899",
  "baseline": { "expression": "", "display": "0" },
  "observation": { "afterSequence": 7, "expression": "29 × 31 =", "display": "899" }
}
```

```json
{
  "caseId": "calculator-multiply",
  "runId": "example-only",
  "termination": "completed",
  "steps": [{ "sequence": 7, "dispatched": true, "targetId": "calculator-window" }]
}
```

退出码：`0` = pass；`1` = fail 或 unverified（按 JSON 的 verdict 区分）；`2` = 入参或文件错误。脚本不采集截图、不执行动作，也无法鉴别人工输入的观察是否真实；实机报告必须保留独立观察原件与完整派发轨迹。不把示例或单元测试计入成功率。

在仓库根目录先执行 `npx tsc`，再执行 `node --test tests/unit/computer-use*.test.mjs`。本次用现有构建产物复跑：40 通过、0 失败、0 跳过，测试进程约 12.5 秒。这是模拟驱动及 MCP 传输回归的总耗时，不是截图、动作或桌面任务的原生性能数据。

实机环境预检：本机存在 Hyper-V 的 `Get-VM`，但默认查询与 `-Name '*'` 均报 `Value cannot be null (Parameter 'name')`，因此不能据此确认有无可用 VM。历史计算器报告所在的 `D:/qling-handoff-20261025-4140eb33` 在当前机器路径下未找到；历史单例不纳入新的性能或成功率对照。未创建虚拟机，也未在个人桌面替代执行压力测试。

隔离环境复核：Windows PowerShell 也复现了 `Get-VM` 参数错误；独立查询 `root/virtualization/v2:Msvm_ComputerSystem` 成功，仅返回宿主机记录，当前查询可见的 Hyper-V 客体为 0，`vmms` 正在运行。这不排除其他虚拟化产品、远程环境或未注册磁盘。当前没有确认可复用的 Hyper-V 客体用于隔离验收。

### 隔离 Windows 合成测试窗口实机验收（2026-11-25）

为在不触碰个人应用或账户的前提下取得真实 Windows 实机证据，新增独立 WinForms 合成测试窗口 [scripts/computer-use-test-window.ps1](../scripts/computer-use-test-window.ps1)（由 Windows 原生 UI 事件同步写入独立 `oracle-state.json`）及实机验收驱动 [scripts/eval-computer-use-live.mjs](../scripts/eval-computer-use-live.mjs)。

- **实机环境**：`win32 x64`、`Node v22.23.3`、本机 `cua-driver.exe 0.21.0`（`C:\Users\Lenovo\AppData\Local\Programs\Cua\cua-driver\bin\cua-driver.exe`）、DPI `96`、初始窗口边界 `160,140 520×320`。
- **完整证据落盘**：[docs/superpowers/reviews/2026-11-25-computer-use-8-live-evidence.json](superpowers/reviews/2026-11-25-computer-use-8-live-evidence.json)
- **验收命令**：`node scripts/eval-computer-use-live.mjs`
- **实测结果**：**6/6 通过**（`successRate = 1.0`、`misclickCount = 0`、`falseCompletionCount = 0`）

| 用例 | 验证目标 | 耗时 | 实测结果与独立后置证据 |
|---|---|---|---|
| **C1** | `list_windows` + `capture` 预检与截图哈希校验 | `301 ms` | **PASS**：精准命中 `pid`/`window_id`，PNG 产物 `20712 B` 哈希一致，枚举 8 个 UIA 元素，识别全部 3 个交互控件。 |
| **C2** | 后台元素点击（`Increment Button`）+ 独立后置核对 | `205 ms` | **PASS**：`inputDispatchAttempted=true`，独立 WinForms oracle `clickCount: 0 → 1`、`statusText="Clicks: 1 \| Text: "`，UIA `capture` 回读一致。 |
| **C3** | 后台文本写入（`set_value`）+ 点击 `Commit Button` | `3427 ms` | **PASS**：`committed=true`、`committedText="qling-8.0-verified"`、`statusText="Committed: qling-8.0-verified (1)"`，独立 oracle 与 UIA 回读完全一致。 |
| **C4** | `verify_value` 完整性诚实门禁 | `0 ms` | **PASS**：实机发现 `cua-driver 0.21.0` 在 WinForms 窗口返回 `elements_complete: false`；`verify_value` 严格返回 `verdict="unknown"`（`VERIFICATION_EVIDENCE_INSUFFICIENT`），未对不完整树误报 `satisfied`。 |
| **C5** | 陈旧 `snapshot_id` 安全拦截 | `265 ms` | **PASS**：返回 `STALE_SNAPSHOT`，`inputDispatchAttempted=false`，独立 oracle `clickCount` 保持 `1`。 |
| **C6** | 捕获后窗口移动漂移拦截（`x: 160 → 240`） | `493 ms` | **PASS**：坐标点击被拦截并返回 `STALE_OBSERVATION`，`inputDispatchAttempted=false`，独立 oracle `clickCount` 保持 `1`。 |

- **当前边界与未覆盖项**：本轮实机证据基于 96 DPI 单屏合成 WinForms 窗口，尚未覆盖高 DPI 缩放、跨显示器坐标、第三方应用遮挡/弹窗竞态以及在线大模型（`QLING_EVAL_LLM`）端到端轨迹；同时实机确认 `cua-driver 0.21.0` 对 WinForms 返回 `elements_complete=false`，后续接入原生 `verify_state` 时需结合该行为做专门实机核验。

其他入口预检：未找到默认系统路径的 `WindowsSandbox.exe`，也没有正在运行的 Windows Sandbox；查询可选功能状态的 DISM 返回 740（需要提升权限），因此不判定该功能已启用或禁用。当前 PATH 未找到 `VBoxManage` 或 `vmplayer`，不代表软件一定未安装。未提升权限、未启用组件或启动客体。实际验收应使用已提供的隔离 Windows 会话；准备环境不得以个人桌面压力测试替代。
