# 轻灵 Qling

<!-- source-version: 2.0.0 | published-version: 1.5.0 -->
源码版本（`main`）：**2.0.0**（开发主线，尚未向外部安装包渠道发布）。当前已核验全渠道发布的最新安装包版本为 **`v1.5.0`**（GitHub Release、npm、WinGet 官方源与公共 Scoop bucket）——各渠道核验状态见 [分发状态](#分发状态)。

[![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933?logo=node.js&logoColor=white)](#安装)
[![GitHub Release](https://img.shields.io/github/v/release/Zzy-min/qling?label=release)](https://github.com/Zzy-min/qling/releases/latest)
[![npm](https://img.shields.io/npm/v/@qlingzzy/qling?label=npm)](https://www.npmjs.com/package/@qlingzzy/qling)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.en.md) · [安装指南](docs/install.md) · [60 秒演示](docs/demo.md) · [CHANGELOG](CHANGELOG.md)

**面向中文开发者的本地优先 AI Agent 工作台（CLI / TUI / Qling Desktop），内置全生态大模型凭据感知路由。**

轻灵把多模型智能路由、聊天、工具执行、权限、记忆、恢复、后台任务、桌面可视化自动化与原生桌面端工作台收进统一控制面。它不把“模型说完成了”当作完成：每次运行都有明确终态、工具时间线和分域结果验收，失败可以暂停并保留上下文，长任务可以在终端关闭后继续。

> 状态和诊断默认留在本机；模型请求只发送给你明确配置的 Provider。使用 Ollama 时，模型也可以运行在本机。

[下载最新 Release](https://github.com/Zzy-min/qling/releases/latest) · [查看安装方式](docs/install.md) · [提交问题](https://github.com/Zzy-min/qling/issues)

## 为什么是轻灵

多数 Agent CLI 解决的是“让模型调用工具”。轻灵更关注工具调用之后的问题：状态保存在哪里、失败是否被如实呈现、终端断开后任务怎么办、成本信息是否完整，以及你能否看见一条可复查的证据链。

| 特点 | 轻灵如何实现 | 入口 |
|---|---|---|
| **本地优先，而非本地幻觉** | 会话、checkpoint、记忆、任务、运行 trace 和诊断默认写入 `~/.qling/`；远程 Provider 边界会明确展示。 | `qling privacy`、`qling storage`、`qling doctor` |
| **终态可信** | 运行只会进入 `succeeded`、`paused`、`exhausted`、`failed` 或 `canceled`；未完成任务不会伪装成成功。 | `qling run ... --json`、Dashboard |
| **证据链可见** | 工具开始/结束、失败分类、恢复动作、用量来源和运行状态进入结构化事件与本地 trace。 | `/trace`、`/usage`、`qling dashboard start` |
| **中断后可继续** | checkpoint、session resume、workflow resume 和 Mission 保存运行身份与恢复上下文。 | `/checkpoint`、`/resume`、`qling mission` |
| **中文终端原生** | 中文帮助与别名、slash 命令面板、补全、多行编辑、历史搜索和 managed scrollback。 | `qling`、`/help`、`qling 快捷键` |
| **安全边界可解释** | 权限策略、guard、写入沙箱、密钥脱敏和本地 Daemon 鉴权不是隐藏开关。 | `/permissions explain`、`/config`、`/hooks` |
| **扩展但不失控** | 支持本地 Markdown skills、MCP、生命周期 Hooks、签名清单插件、ACP 和 SDK。 | `/skill`、`qling mcp`、`qling acp` |
| **全生态模型感知路由** | 借鉴 Codex Router 架构，支持凭据感知就绪徽标、分组折叠、实时别名搜索与跨厂商安全切换；纳管国内外现役旗舰。 | `/model`、`/model list`、`qling models` |
| **Codex 风格桌面工作台** | Electron + React 原生桌面端，提供左右双侧边栏（左侧项目线程分组、右侧 Diff 审查手风琴与时间线）、内置文档阅读器与内置网页浏览器（`Ctrl+Shift+B`）。 | `npm run desktop`、`qling desktop` |
| **Computer Use v3 后台可视化执行** | 动作内联截屏、多步 `batch` 宏与非抢焦窗口恢复，搭配后台实时画中画与虚拟 AI 光标回显，不干扰前台鼠标。 | Desktop 画中画 / Computer Use 画布 |
| **分域结果判定 v3 与效率守卫 v2** | 按 `coding` / `computer_use` / `research` / `document` 分域核验完工证据（含 OOXML/PDF/图片结构完整性校验），支持 `agent`/`plan`/`auto`/`turbo` 模式自动记忆。 | 连续任务循环、Desktop 模式切换 |

## 它是怎样工作的

```mermaid
flowchart LR
    A["TUI / Headless / ACP / Mission"] --> B["Agent Runtime"]
    B --> C["Provider Gateway"]
    B --> D["Tools / MCP / Skills"]
    D --> E["Guard + Permissions + Verification"]
    B --> F["RunOutcome + Recovery"]
    E --> G["Local state / traces / memory"]
    F --> G
    G --> H["Dashboard / resume / recap"]
```

同一套运行内核服务于交互 TUI、脚本化 NDJSON、编辑器 ACP 和后台 Mission。Provider、MCP registry、Memory 与工具 dispatcher 绑定到当前 Agent，避免并发 Agent 之间串线；关键 JSON 状态采用原子写入与备份恢复。

## 安装

四种入口的差别只在安装形态，运行时内核完全一致。

### Windows 便携包

从 [GitHub Releases](https://github.com/Zzy-min/qling/releases/latest) 下载 `qling-win-x64.zip`，解压后运行 `qling.exe`。内置 Node v22.23.3，无需系统 Node。

### WinGet（Windows）

```powershell
winget install --id Zzy-min.qling -e
```

官方源已收录 `1.3.1`、`1.4.1` 与 **`1.5.0`**（[PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170) 已合并发布）；若本地索引尚未刷新，先执行 `winget source update`。

### npm

```bash
npm install -g @qlingzzy/qling
qling --version
```

npm 上 `latest` 已发布 **1.5.0**（若本机使用国内镜像尚未同步，安装时可显式加 `--registry=https://registry.npmjs.org/`）。

### 从源码启动

```bash
git clone https://github.com/Zzy-min/qling.git
cd qling
npm install
npm run build
node dist/index.js --version   # 应输出 qling/2.0.0
```

`npm run build` 会依次清理 `dist/`、编译 TypeScript、构建 Dashboard。桌面端另需 `npm run desktop:build`（会自动先构建后端）。

## 配置模型

最快方式：

```bash
qling setup
```

直接运行 `qling`：交互式终端缺少当前连接时，自动选择 ChatGPT 账号、Grok 账号、API Key 或本地模型。保存后在同一进程进入对话；`qling setup` 可重新配置。API Key 隐藏输入，非敏感连接档案和凭据引用保存在状态目录的 `auth/`，Qling 保存的 API Key 和 ChatGPT 凭据在 Windows 使用当前用户 DPAPI 加密，macOS/Linux 使用私有目录和 0600 文件权限保护（并非系统钥匙串加密）；Grok 凭据由官方 CLI 存储和管理，Qling 仅保存连接引用。现有 `.env` 和高级设置不会被替换。

`qling login [chatgpt|grok]` / `/login` 重新授权；`qling logout [provider]` / `/logout` 只退出 Qling 连接，不退出 Grok 官方 CLI 的全局会话；保留已退出的账号选择元数据，防止重启后自动改用 API 计费。Grok 账号需自行安装 [官方 Grok Build CLI](https://x.ai/cli)，Qling 不会自动安装。`qling auth status` / `/authstatus` 只检查本地状态，不刷新或发送模型请求。账号目录失败时可手填模型并标记尚未验证；登录成功不代表订阅权限或推理已验证。

默认 Goal Evaluator 跟随当前连接，切换和退出立即生效；独立评估服务必须配置自己的 Key。账号模式下，梦想整理和会话图谱摘要使用本地降级；语义向量需独立的 `QLING_MEMORY_SEMANTIC_ENDPOINT` 和 `QLING_MEMORY_SEMANTIC_API_KEY`，视觉需独立的 `QLING_VISION_PROVIDER` 和 `QLING_VISION_API_KEY`。这些辅助路径不会复用旧连接的 Key 或把账号引用当作 token 发送。

无 TTY、管道和 `run --json` 不弹向导；缺连接返回 `LLM_CONNECTION_REQUIRED` 和 `qling setup` 指引。已有环境变量仍兼容，供应商变量优先于档案中的 API Key；账号模式不会回退到 API 计费。也可手动设置环境变量：

```powershell
[Environment]::SetEnvironmentVariable('QLING_LLM_API_KEY', '<your-key>', 'User')
```

### 配置优先级

未选择新连接档案时，从低到高：

1. 内置默认值
2. 工作目录 `qling.config.{yaml,yml,json}` 或 `--config <path>`
3. `QLING_LLM_*` 环境变量
4. CLI `--provider` / `--model` / `--endpoint` / `--api-key`
5. 当前进程里的 `/model` 会话切换（不写回配置文件）

只给 `--provider` 或 `QLING_LLM_PROVIDER`、且 endpoint/model 仍是默认值时，会用该 provider 的预设补齐 endpoint 和 model。`QLING_LLM_API_KEY` 只属于启动时的 provider，不会在切换供应商后继续当成新供应商的密钥。

> 第 4 层的四个参数同样出现在 `qling --help` 的“全局参数”清单中；解析实现在 `src/cli/startup-contract.ts`。

各供应商使用自己的环境变量：

| Provider | 环境变量 | 说明 |
| --- | --- | --- |
| deepseek | `DEEPSEEK_API_KEY` | 深度求索官方系列 |
| dashscope | `DASHSCOPE_API_KEY` | 阿里云百炼全系列（Qwen、Qwen-Coder） |
| zhipu | `ZHIPU_API_KEY` | 智谱 GLM 系列 |
| moonshot (kimi) | `MOONSHOT_API_KEY` | 月之暗面 Kimi 系列 |
| minimax | `MINIMAX_API_KEY` | MiniMax 系列 |
| mimo | `MIMO_API_KEY` | 小米 MiMo 系列 |
| siliconflow | `SILICONFLOW_API_KEY` | 硅基流动云端算力底座（DeepSeek/Qwen 等开箱即用） |
| mistral | `MISTRAL_API_KEY` | Mistral AI / Vibe Code 密钥专项支持 |
| openai | `OPENAI_API_KEY` | OpenAI 官方系列 |
| anthropic | `ANTHROPIC_API_KEY` | Anthropic Claude 系列 |
| gemini | `GEMINI_API_KEY` | Google Gemini 系列 |
| xai | `XAI_API_KEY` | xAI API（Grok） |
| openrouter | `OPENROUTER_API_KEY` | OpenRouter 全球聚合接入 |
| ollama | *(免 Key)* | 本地离线大模型引擎（默认 `http://localhost:11434/v1`） |
| chatgpt / grok-account | *(CLI/OAuth 会话)* | 官方账号直连（Grok 会话已自动补齐客户端版本校验，避免 426） |

具体型号以 `qling models` 与 `/model list` 的运行时输出为准，本文不固化模型清单。

### 交互式模型选择器与智能路由 (`/model`)

轻灵内置了借鉴 Codex Router 架构的多层级凭据感知模型选择器：

- **凭据感知徽标**：
  - `★ 当前`：当前会话激活的模型与提供商；
  - `✓ 已就绪`：环境变量已配齐对应 API Key，可直接无缝切换；
  - `⚡ 免Key`：本地模型（Ollama 等）或无需鉴权的端点；
  - `🔒 账号`：ChatGPT / Grok 官方 CLI 托管会话；
  - `○ 需配Key`：尚未配置密钥，选择器会明确提示缺少哪个具体变量（例如 `MOONSHOT_API_KEY`）。
- **多层级分类与 Section 折叠**：按国内推荐厂商、国际主流大模型、本地引擎与账号直连分类展示，并标注每个分类下的模型数量。
- **实时键入过滤与别名定位**：在 TUI 中输入 `/model` 打开浮层后可直接敲字过滤；内置厂商缩写字典（`ds`、`qwen`、`kimi`、`claude`、`gpt`、`glm`、`grok` 等）可瞬间定位。
- **上下文感知与安全隔离**：
  - 自动展示模型的上下文窗口规格（例如 `1M ctx · 131k out`）；
  - 严格遵循单一服务商密钥安全隔离：`/model use <preset>` 切到另一家且没有对应 key 时会拒绝切换，绝不把上一把 key 发到新端点；
  - 默认只列出当前服务商的预设与已知模型，仅当显式运行 `qling models --all` 或 `/model list --all` 时才列出全部预设模型，且绝不会向其他服务商发请求或读取其他 Key。

常用子命令：

```text
/model                  # 在 TUI 中打开交互式多层级模型选择器（无 TUI 时打印分组清单）
/model list [--all]     # 列出模型与凭据就绪状态（--current 仅查看当前厂商）
/model list --remote    # live 探测当前厂商的远程 /models 接口并列出最新模型
/model status           # 查看当前生效的模型、厂商、上下文窗口及建议
/model use <preset>     # 快速切换提供商底座（如 /model use qwen）
/model <model_name>     # 快速切换当前提供商下的具体模型
/model help             # 查看完整模型操作帮助
```

新开终端后运行：

```bash
qling doctor
qling run "分析当前仓库并列出三个最值得修复的问题"
```

支持 OpenAI 兼容 Provider，也可以在安装并启动 Ollama 后使用本地模型：

```text
/model use ollama
```

## 60 秒体验路径

```bash
qling doctor
qling
```

进入 TUI 后：

```text
/help
/plan on
分析这个仓库，先给计划，再执行检查
/trace
/usage
```

你会看到：

1. `doctor` 只读取本机状态与 loopback 服务，不调用模型。
2. `/` 打开可见的命令面板，命令不会藏在提示词后面。
3. 工具执行形成时间线，而不是只返回一句“已完成”。
4. 受控失败进入恢复或暂停状态，并保留失败上下文。
5. `qling mission start` 可以把长任务交给本地 Daemon，终端关闭后继续运行。

完整录制脚本见 [docs/demo.md](docs/demo.md)。

## 可信执行与恢复

轻灵公开区分五种运行结果：

| Outcome | 含义 | Headless 退出码 |
|---|---|---:|
| `succeeded` | 任务完成并产生最终文本 | `0` |
| `paused` | 工作流保留失败上下文，等待恢复或人工决策 | `2` |
| `exhausted` | 达到迭代上限，任务仍未完成 | `2` |
| `failed` | 结构化终止失败 | `1` |
| `canceled` | 用户或上层运行时取消 | `130` |

脚本和 CI 可以读取版本化 NDJSON：

```bash
qling run "检查项目并输出结论" --json
```

输出包含 `schemaVersion: 1`、执行事件、最终 `outcome` 和 usage。若 Provider 用量、价格或子代理 usage 不完整，轻灵会标记 `costIsPartial` / `usageIsIncomplete`，不会把估算值伪装成精确账单。

恢复入口：

```text
/checkpoint before-refactor
/sessions
/resume latest
/recover status
/rewind
```

```bash
qling --continue
qling --resume <session-id>
qling workflow resume <workflow-id>
```

重复动作只产生一次 `loop_detected` 停止信号；压缩失败会保留原历史并发出 `compaction_failed`，避免自动重试循环。

## TUI：命令可发现，草稿不易丢

`qling` 默认进入 TUI。按 `/` 打开命令候选，输入前缀过滤，`Tab` 补全但不自动执行。状态线显示模型、session、分支、权限模式、目标、后台任务和用量状态。

常用 slash 命令（从 189 个已注册命令中精选）：

| 类别 | 命令 |
|---|---|
| 会话 | `/checkpoint`、`/sessions`、`/resume`、`/rewind`、`/fork`、`/export`、`/exports` |
| 执行 | `/plan`、`/goal`、`/verify`、`/recover`、`/trace`、`/diff`、`/loop`、`/refine` |
| 上下文 | `/context`、`/usage`、`/compact`、`/repomap`、`/clear` |
| 本地知识 | `/skill`、`/memory`、`/dream`、`/distill`、`/knowledge` |
| 安全诊断 | `/privacy`、`/permissions`、`/doctor`、`/config`、`/mcp`、`/hooks`、`/sandbox`、`/trust` |
| 后台任务 | `/mission`、`/agents`、`/tasks`、`/dashboard`、`/mode` |
| 模型与账号 | `/model`、`/login`、`/logout`、`/auth` |

完整清单以 TUI 内 `/help` 或 `qling help` 为准；命令注册表由 `scripts/entry-consistency.mjs` 在 CI 中校验。

<details>
<summary>查看与代码保持同步的 TUI 快捷键</summary>

| Key | Behavior |
|---|---|
| `Enter` | 发送当前输入。 |
| `Tab` | 空输入且有轮次时进入 managed scrollback；无轮次时打开 `/agents`；slash 前缀补全；其他草稿保留并提示。 |
| `Shift+Tab` | 循环 normal → plan → auto(Always-approve) → normal，并保留草稿。 |
| `Ctrl+N` | 插入换行，继续编辑多行 prompt。 |
| `Ctrl+R` | 搜索本会话内输入历史，未命中时保留草稿。 |
| `Ctrl+A / Ctrl+E` | 移动到输入开头 / 结尾。 |
| `Ctrl+U / Ctrl+K` | 删除光标前 / 后的输入内容。 |
| `Ctrl+L` | 清空当前终端视图并重绘输入栏，不丢弃正在编辑的内容。 |
| `Ctrl+C` | 非空输入时清空；空输入时再次 Ctrl+C 确认退出。 |
| `Ctrl+Z` | 恢复最近一次被 Ctrl+C 清空的本地草稿。 |
| `Ctrl+D` | 空输入时退出；非空输入时保留草稿并提示。 |
| `Esc` | 关闭浮层并恢复焦点与草稿；不提交输入。 |
| `↑ / ↓` | 浮层中导航；输入区切换历史并恢复未发送草稿。 |
| `Ctrl+O` | 切换后续长工具输出的展开 / 折叠显示。 |
| `Ctrl+\` | 打开 / 关闭会话切换器。 |
| `PgUp / PgDn` | 在 managed scrollback 当前轮内翻页。 |

完整列表以 `qling shortcuts` 或 `/shortcuts` 为准。

</details>

实验性 token streaming 默认关闭。只为交互 TUI 开启：

```yaml
experimental:
  streaming_chat: true
```

也可设置 `QLING_EXPERIMENTAL_STREAMING_CHAT=true`。Headless、Mission 和 ACP 默认继续使用完整响应；不支持流式的 Provider 会单次回退，不重复请求。

## Qling Desktop 桌面工作台

```bash
npm run desktop:build   # 构建后端与桌面端渲染器
npm run desktop         # 启动 Qling Desktop（等价于 qling desktop）
npm run desktop:test    # 运行桌面端单元测试（当前 13 文件 / 45 用例）
npm run desktop:smoke   # Electron 冒烟启动
```

- **Codex 风格双侧边栏**：左侧按项目目录折叠分组线程，支持置顶、按需搜索与多维筛选以及底部固定设置入口；右侧提供胶囊导航、可折叠的代码变更 Diff 审查手风琴（双列行号）、垂直导轨时间线与可视化上下文用量条。
- **侧边栏内置文档阅读器**：支持直接在应用内预览 Markdown、PDF（按页渲染）、DOCX、PPTX、XLSX、CSV、JSON、图片与代码文件，对话产出的文档可一键在侧边栏打开。大文件按前缀读取并标注截断，不会把整份文件读进内存。
- **侧边栏内置浏览器与网页直搜**：按 `Ctrl+Shift+B` 打开多标签隔离 `<webview>` 浏览器，支持关键词直搜、前进/后退/刷新与一键引用当前网页摘要到对话上下文。
- **Computer Use 后台实时可视化**：后台执行 GUI 操作时（内联截屏、多步 `batch` 宏、非抢焦窗口恢复）通过可折叠画中画（Mini PiP）与全幅画布实时回显虚拟光标、点击涟漪和拖拽轨迹，不抢占前台鼠标焦点。
- **模式自动记忆与 Turbo 模式**：支持 `agent` / `plan` / `auto` / `turbo` 模式自动持久化记忆，重启后恢复上次工作模式。

> `npm run desktop` 等价于 `qling desktop`，但 npm 包与便携包不包含 `desktop/` 运行时目录。从安装包执行 `qling desktop` 会明确提示改用桌面端发布包或从源码执行 `npm run desktop:build`，而不是静默失败。

## 长任务与本地 Dashboard

```bash
qling daemon start
qling mission start "完成仓库审查并生成报告"
qling mission list
qling mission attach <id>
qling dashboard start
```

Mission 支持 `start`、`list`、`show`、`logs`、`attach`、`pause`、`resume`、`cancel`、`retry`，并带有 `stop` / `terminate` / `respawn` 直观别名。暂停状态会保存 session、消息上下文和 `runId`；Daemon 重启后可以从已保存的运行状态继续。

Daemon 默认只监听 `127.0.0.1`，自动生成本地 bearer token。非 loopback 监听必须同时显式允许远程绑定并保持鉴权开启。

## Skills、MCP 与集成

### 本地 Skills

Markdown skill 可以放在内置、用户或工作区目录，通过以下方式发现和读取：

```text
/skill list
/skill search test
/skill fix-failing-test
/fix-failing-test
```

内置 slash 命令优先于同名 skill，避免扩展覆盖核心控制面。技能支持文件（`references/`、`templates/`、`scripts/`）的写入会按物理路径校验：若这些目录被符号链接指向技能目录之外，写入会被拒绝。说明见 [docs/skills.md](docs/skills.md)。

### MCP

```bash
qling mcp
qling mcp presets
qling mcp add ...
```

MCP 支持 stdio 与 HTTP transport。默认 eager 暴露保持兼容，也可以启用按需 `search_tool` / `use_tool` catalog；输出按 UTF-8 字节限制并返回截断元数据，HTTP 错误不会作为正常工具消息交付。

### 其他入口

- `qling acp`：ACP v1 NDJSON stdio，供编辑器接入。
- `@qlingzzy/qling` SDK：复用 AgentLoop 与结构化 `RunOutcome`，见 [docs/sdk.md](docs/sdk.md)。
- JSON lifecycle Hooks：`SessionStart/End`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`。
- 本地插件源：受签名清单约束，通过 `/plugin` 管理。
- Channels：console、Telegram、Slack；未配置的通道只在 `doctor` 中告警。

## 本地数据、安全与隐私

默认状态目录是 `~/.qling/`，可通过 `--file-state-dir` 覆盖。常见内容包括：

- sessions、checkpoints、exports
- workspace/global memory 与 WAL
- mission、workflow、goal、loop task 状态
- 脱敏后的 run traces 与本地审计 artifacts
- Daemon token、插件索引与通道状态

快速检查：

```bash
qling privacy
qling storage
qling config
qling permissions
qling doctor
```

安全默认值：

- API key 不进入 Prompt、trace、日志或错误正文。
- `setup` 不把 API key 写入 `.env`。
- 写工具默认受 workspace sandbox、权限策略与 guard 约束。
- Daemon 默认 loopback + bearer 鉴权，请求体默认限制 1 MiB。
- OTEL 默认关闭；即使显式启用也只允许元数据模式，不导出对话内容。
- 记忆损坏时优先备份恢复并进入只读降级，不用空数据覆盖损坏文件。
- 桌面端审批审计只记录脱敏后的参数，并以 `0600` 权限落盘。
- 工作区切换会撤回上一个项目注入的环境变量，避免 `.env` 串味。

## 常用 CLI

```bash
# 交互与脚本
qling
qling chat
qling repl
qling run "任务"
qling run "任务" --json
qling acp

# 本地状态
qling status
qling doctor
qling privacy
qling storage
qling context
qling recap latest 5

# 会话与恢复
qling sessions
qling checkpoint before-change
qling --continue
qling workflow resume <id>

# 后台与扩展
qling daemon start|status|stop
qling mission start|list|show|logs|attach|pause|resume|cancel|retry
qling dashboard start
qling memory status|search|sources|practices|graph|show|reindex
qling mcp
qling discovery sync
qling desktop
```

部分中文别名：

```bash
qling 帮助
qling 诊断
qling 状态
qling 代理
qling 使命 列表
qling 日志 <id>
```

完整、实时的命令基线以 `qling help`、`qling shortcuts` 和 TUI 内 `/help` 为准。

## 项目结构

```text
desktop/                 Electron + React 原生桌面工作台（Codex 双侧边栏、文档阅读器、内置浏览器、CUA 画布）
src/
  agent-loop.ts          SDK 兼容入口与 Agent 生命周期
  agent/                 主循环、工具编排、压缩与子任务
  agents/                子代理与团队协作
  auth/                  账号连接、托管凭据与加密存储
  channels/              console / Telegram / Slack 通道
  cli/                   CLI 契约、setup、headless JSON、启动参数解析
  commands/              slash 命令注册表（189 条）
  computer-use/          桌面视觉自动化引擎（batch 宏、非抢焦恢复与实时画布事件流）
  dashboard/             本地 Mission Control 后端
  dashboard-web/         Dashboard 前端
  desktop/               桌面端桥接服务、文档预览服务、审批代理与 Computer Use 服务
  documents/             文档解析、OOXML/PDF 结构完整性校验与渲染支持
  eval/                  评测运行器与判分逻辑（模块版为独立包）
  execution/             事件、失败分类、恢复与 RunOutcome
  git/                   Git 集成
  guard/                 权限、过滤、速率限制与审计
  harness/               工具能力探测与 harness 运行时
  hooks/                 生命周期 Hooks
  i18n/                  多语言文案
  lsp/                   LSP 客户端
  mcp/                   MCP registry、transport 与 tool catalog
  memory/                WAL、投影、向量索引与知识整合
  metrics/               本地指标采集与落盘
  mission/               后台使命状态机
  onboarding/            首次运行引导
  persistence/           原子 JSON 持久化
  pipeline/              Prompt、Hooks 与验证管线
  plan/                  计划模式与任务分解
  plugins/               签名清单插件与动态发现
  providers/             Provider gateway、错误分类与 streaming
  repo-index/            仓库索引
  runtime/               运行时根目录、项目画像与路径解析
  session/               session、goal、task 与 scheduler
  skills/                Skill 发现、管理与安全扫描
  tools/                 内置工具与实验性 anchored edit
  tui/                   终端状态、输入、布局与渲染
  utils/                 通用工具
tests/
  unit/                  单元和契约测试（2100+ 用例）
  smoke/                 CLI、打包与进程级冒烟测试
desktop/src/             桌面端渲染器（React）
scripts/                 构建、评测、打包与一致性校验脚本
docs/                    安装、SDK、Skills、Computer Use 等文档
docs/superpowers/        设计规格、实施计划与评审记录
```

## 开发与验证

```bash
npm install
npm run build          # clean + tsc + dashboard:build
npm run pack:modules   # 生成核心和五个可选 npm 包，见 docs/modules.md
npm run pack:offline   # 同平台离线包，包含本机 ABI 对应的运行依赖
npm test               # 全量单元测试
npm run test:smoke     # 进程级冒烟
npm run desktop:build  # 后端 + 桌面端渲染器
npm run desktop:test   # 桌面端单元测试
npm run ci:check       # 完整门禁
```

`ci:check` 依次执行：Dashboard 测试 → 构建 → 入口一致性（命令注册表与 help 对齐）→ 单元测试 → 冒烟测试 → 核心评测（eval-smoke / tasks / anchored-edit / harness / context / memory / long-run / multi-agent）→ 打包清单校验 → 依赖分层校验（`--strict`）。

关键单项评测：

```bash
npm run eval:smoke
npm run eval:recovery
npm run eval:tasks
npm run eval:anchored
npm run eval:llm            # 需要真实 Provider
npm run eval:agent-repo     # 需要真实 Provider
npm run validate:packaging
npm run dep:layers -- --strict
npm run entry:check
```

涉及恢复、打包或实验编辑时，仍应单独运行对应评测并执行 `git diff --check`。后台周期定时器已调用 `.unref()`，测试套件同时使用 `--test-force-exit` 防止外部句柄占满 CI 超时；Linux CI 同步执行 `desktop:typecheck`、`desktop:test` 与 `desktop:build`。

## 分发状态

以下状态核验于 **2026-12-02**，此后以各渠道页面为准：

| 渠道 | 已核验状态 | 核验方式 |
|---|---|---|
| 源码（`main`） | **`2.0.0`**（与 `desktop/package.json` 对齐；尚未发布到外部渠道） | `node dist/index.js --version` |
| GitHub Release | **`v1.5.0`**（最新 Release，附 ZIP / TGZ / `SHA256SUMS`） | `releases/tag/v1.5.0` |
| npm `@qlingzzy/qling` | **`1.5.0`**（`latest`） | `npm view @qlingzzy/qling dist-tags --registry=https://registry.npmjs.org/` |
| WinGet | 官方源已收录 **`1.3.1`**、**`1.4.1`** 与 **`1.5.0`**（[PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170) 已合并发布） | upstream manifest 目录 |
| 公共 `Zzy-min/scoop-qling` bucket | **`1.5.0`**（便携 ZIP + hash 与 GitHub Release 对齐） | bucket `qling.json` |
| Scoop Extras | 未收录（PR #18307 属于无关包） | — |

**`1.5.0` 是当前已核验发布的最新安装包版本；`main` 源码版本为 `2.0.0`（尚未向外部渠道发布）。** 其余渠道状态与上面表格一致，各渠道仍可能按独立节奏发布，不要从单一渠道推断其他渠道已同步。

安装与校验命令见 [安装指南](docs/install.md)。

## 已知问题

本次全量核对确认并已处理的问题：

- `qling --help` 的“全局参数”清单原先缺少 `--provider` / `--model` / `--endpoint` / `--api-key`，而这四个参数在 `src/cli/startup-contract.ts` 中确实会被解析并生效。现已补入帮助文本。
- 早期 README 列出的 `/queue` 并不在命令注册表中，已从本文移除；后台任务请用 `/tasks`、`/agents` 或 `/mission`。
- 桌面端 npm 包不含 `desktop/` 运行时目录，`qling desktop` 从安装包执行会给出明确指引而不是静默失败。

## 当前边界

- 需要配置远程 OpenAI 兼容 Provider，或自行启动本地 Ollama，模型任务才能运行。
- token streaming、browser act、LSP、anchored edit、动态发现和 JSON lifecycle Hooks 中的部分能力仍是显式 opt-in。
- Dashboard 与 Daemon 面向本机控制面；远程暴露需要额外安全配置，不建议直接公开到互联网。
- `browser_fetch` 需要单独安装 Playwright Chromium。
- Computer Use 依赖外部 `cua-driver`，默认关闭。
- 桌面端接管（takeover）只能取消本地等待；远程驱动是否真正停止输入无法由本地确认，界面会如实标注未知状态。
- GitHub Release、WinGet、npm 与 Scoop 可能处于不同版本节奏，请以各分发渠道显示的版本为准。

## 长任务的轮次与工具计数

普通 CLI/TUI、ACP 和任务服务默认采用连续任务循环。`runtime.max_steps` 是模型响应的检查点窗口（默认 50），不是工具调用次数或任务结束条件；达到窗口后保存检查点并继续原任务，不需要再输入“继续”。停滞提示不重置已执行工具、变更账本或验证状态。

```yaml
runtime:
  iteration_policy: continuous
  max_steps: 20             # 每 20 次模型响应检查点续跑
  max_model_turns: 0        # 不设置模型轮次硬上限；仍服从取消、安全和费用预算
```

可设置 `max_model_turns: 100`，在单次执行/恢复达到该模型响应预算时暂停，保留会话；`iteration_policy: fixed` 恢复旧的 `max_steps` 硬上限行为。环境变量对应 `QLING_RUNTIME_ITERATION_POLICY` 和 `QLING_RUNTIME_MAX_MODEL_TURNS`，`/config` 可查看生效值。连续模式可能运行更久并消耗更多 Token，应按需要配置硬预算。

SDK 直接创建 Agent 和子代理仍默认使用固定 `maxIterations` 预算；SDK 可显式设置 `iterationPolicy: "continuous"` 与 `maxModelTurns`。每个模型响应可以请求零个、一个或多个工具；工具超时、模型请求重试和工具停滞分别处理，不应混同为任务失败。

## 文档

- [安装与卸载](docs/install.md)
- [60 秒演示](docs/demo.md)
- [SDK](docs/sdk.md)
- [Skills](docs/skills.md)
- [Docker](docs/docker.md)
- [网页与浏览器能力](docs/web-routing.md)
- [Computer Use（实验，默认关闭）](docs/computer-use.md)
- [OTEL 元数据边界](docs/otel.md)
- [架构分层](docs/architecture-layers.md)
- [源码审计与优化报告](docs/qling.html)（基于 `7e53a982` 的历史分析，下载后用浏览器离线打开；优化目标未经实测）
- [1.5.0 源码状态与发布待办](docs/release-1.5.0.md)
- [1.4.1 发布记录](docs/release-1.4.1.md)
- [版本记录](CHANGELOG.md)

## 设计原则

- **Local-first**：重要运行状态默认留在本机，路径与边界可查看。
- **Evidence over optimism**：工具时间线、验证结果和结构化终态优先于模型自述。
- **Recoverable by design**：中断、失败和长任务都必须有可恢复路径。
- **Honest boundaries**：不支持、未配置或信息不完整时明确说明。
- **Terminal-native**：增强终端交互，同时保留纯文本、Headless 和协议入口。

## License

[MIT](LICENSE)
