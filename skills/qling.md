---
name: qling
description: 轻灵 Agent 自身使用指南
---

# 轻灵 Agent 使用指南

## 任务执行三条基本规则
1. **外部工具先关联分析**：调用 bash/url_fetch/browser_fetch/browser_act 等前，先判断工具与任务是否匹配、如何调用、期望输出是什么。opencli 不是默认路径。
2. **成功后总结正确流程**：写清可复现步骤与关键命令，便于用户复用。
3. **失败实事求是**：单流程失败或结果不准时明确承认，附错误证据，不编造成功。

## 快速开始
```bash
cd C:/Users/Lenovo/projects/qling
node dist/index.js "你的任务"       # 一次性执行
node dist/index.js chat             # 流式 TUI（默认）
node dist/index.js repl             # 简易 REPL
```

## 工具列表
- **bash**: 执行 Shell 命令（支持 timeout、cwd 参数）。只有用户明确要求时才用它调用 opencli
- **read**: 读取文件（path, offset, limit）
- **write**: 写入文件（path, content）— 注意：覆盖写入，非追加
- **search**: 搜索文件内容或文件名（pattern, file_glob, context, limit）
- **planner**: 生成任务执行计划（goal）
- **skill**: 动态加载知识文件。用户没点名 opencli 时不要加载它
- **todo**: 任务管理（action: list/add/done/cancel/remove/clear）
- **deepseek_search**: 默认网页搜索，调用 DeepSeek `/v1/tools/search`
- **deepseek_fetch**: 用 DeepSeek `/v1/tools/fetch` 把单个网页转成 Markdown
- **url_fetch**: HTTP API、静态资源，以及没有 DeepSeek 密钥时的兜底
- **browser_fetch**: 需要本机浏览器渲染的只读页
- **subtask**: 隔离子任务执行（独立上下文，共享记忆，深度=1）
- **search_tool**: 查本机能力目录 / MCP 挂载清单。`query=<关键词>` 按名检索返回 schema，`mode="stubs"` 列出全部已挂载工具。**它只读 schema，不执行任何被检索到的工具**——用户问「你调用 X 了吗 / 现在能用 X 吗」时用它查挂载状态，但不能把它当成一次调用。

## opencli（可选，不默认）
- 只有用户明确要求使用 opencli 时，才 `skill name="opencli"`，再 `bash` 执行
- 网页搜索和浏览器控制不要改走这里

## CLI 模式
- `run <task>` — 一次性执行任务后退出
- `chat` — 流式 TUI 模式（默认，无参数时进入）
- `repl` — 简易 REPL 模式

## Guard 安全机制
- M1: URL 白名单、私网拦截、脱敏、审计日志
- M2: 速率限制、内容过滤（PII/注入检测）、工具权限矩阵

## MCP 扩展
- 支持 stdio 和 HTTP (Streamable) 两种 transport
- 工具命名空间: `mcp__{server}__{tool}`
- 核对「到底挂了哪些 MCP 工具」用 `search_tool mode="stubs"`。名字显示成 `mcp__undefined__{tool}` 说明 server 标识没解析出来，**这不等于工具不可用**——要下这个结论必须先真调一次。

## 已知限制
- DeepSeek API 偶尔响应较慢，建议复杂任务设置较长超时
- write 工具不会追加，会覆盖整个文件

## 代用户安装软件
用户说「帮我装 / setup 一下 / 按文档装」时，先加载 `skill name="software-install-and-verify"`：覆盖在非交互 shell 里找安装器的非交互开关（避免卡在向导提问）、后台执行与「卡住/慢」的区分、装完用 doctor + 配置 diff 交底、以及密钥不进聊天的做法。

## 桌面 GUI 操作
用 `computer_use` 操作本机窗口（画图、设置、Office 等）时，先加载 `skill name="windows-gui-automation"`：覆盖一次性 snapshot_id 的调用循环、最小化窗口被拒绝注入的判定与恢复流程、以及用 `IsIconic` 先探测窗口状态的做法。
