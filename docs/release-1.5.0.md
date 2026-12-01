# 1.5.0 源码状态与发布待办

2026-12-01，`main` 源码版本为 **1.5.0**。本文件记录 1.5.0 的**真实状态**：它已合入源码，但**尚未发布到任何分发渠道**。

## 当前分发状态

| 渠道 | 状态 | 证据 |
|---|---|---|
| 源码 `main` | **`1.5.0`** | `node dist/index.js --version` → `qling/1.5.0` |
| Git tag / GitHub Release | 最新为 **`v1.4.1`** | `git ls-remote --tags origin`；releases atom feed |
| npm `@qlingzzy/qling` | **`1.4.1`**（`latest`） | `npm view @qlingzzy/qling dist-tags` |
| 公共 `Zzy-min/scoop-qling` | **`1.4.1`** | `bucket/qling.json` 的 `version` 字段 |
| WinGet 官方源 | 已收录 **`1.3.1`** 与 **`1.4.1`** | `manifests/z/Zzy-min/qling/` 目录清单 |

本仓库内 `packaging/scoop/qling.json`、`packaging/scoop-bucket/qling.json` 与 `packaging/winget/manifests/Zzy-min/qling/1.4.1/` 仍指向 1.4.1，与已发布安装包保持一致。`npm run validate:packaging` 会同时报告源码版本与已发布安装包版本：

```text
validate-packaging OK (source 1.5.0; published installer 1.4.1; mode source)
```

## 1.5.0 的内容

完整条目见 [CHANGELOG](../CHANGELOG.md)。要点：

- Qling Desktop 原生桌面工作台（Electron + React）：Codex 风格双侧边栏、Diff 审查手风琴、时间线、内置文档阅读器与内置浏览器。
- Computer Use v3：动作内联 `auto_capture`、多步 `batch` 宏、非抢焦窗口恢复、`vision_analyze`，以及后台实时画中画与虚拟光标回显。
- 长难任务结果判定 v3 与效率守卫 v2：按 `coding` / `computer_use` / `research` / `document` 分域核验完工证据，含 OOXML/PDF/图片结构完整性校验。
- 智能模型选择器与凭据感知路由（对标 Codex Router），以及 `agent` / `plan` / `auto` / `turbo` 模式自动记忆。
- 全厂商最新模型目录更新；Mistral AI / Vibe Code 专项支持；Grok 账号代理链路修复。

## 发布前待办

按 [1.4.1 发布记录](release-1.4.1.md) 的既有流程逐项执行，不要跳步：

1. **门禁**：`npm run ci:check` 全绿（含 Dashboard 测试、构建、入口一致性、单元、冒烟、核心评测、打包校验、依赖分层）。
2. **版本对齐**：把 `packaging/scoop/qling.json`、`packaging/scoop-bucket/qling.json` 与 `packaging/winget/manifests/Zzy-min/qling/1.5.0/` 更新到 1.5.0，并写入真实 ZIP 的 SHA-256。
3. **便携包**：`npm run build:portable-win`，校验内嵌 Node 版本与 `qling doctor` 输出。
4. **Git tag 与 GitHub Release**：`v1.5.0`，附 Windows ZIP、npm TGZ、`SHA256SUMS` 与构建元数据。
5. **npm**：发布 `@qlingzzy/qling@1.5.0`，确认 `dist-tags.latest` 指向 1.5.0。
6. **Scoop**：`npm run sync:scoop-bucket` 后提交到公共 bucket，核对 version / URL / SHA-256。
7. **WinGet**：`npm run sync:winget-sha` 后提交新 manifest PR，等待官方审核合并。
8. **文档回填**：更新 `README.md` / `README.en.md` 的“分发状态”表与 `docs/install.md` 的渠道表，并把本文件改名或标注为已发布记录。

## 保留边界

- `1.5.0` 的桌面端能力需要 `npm run desktop:build`；npm 包与便携包不含 `desktop/` 运行时目录。
- Computer Use 依赖外部 `cua-driver`，默认关闭。
- 桌面端接管（takeover）只能取消本地等待；远程驱动是否真正停止输入无法由本地确认，界面会如实标注未知状态。
- 源码版本领先于渠道版本时，README 的版本徽章反映的是渠道版本，不是源码版本。
