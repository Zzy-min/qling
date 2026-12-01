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

## 发布进度

本地构建与清单准备**已完成**，剩余步骤需要真实发布凭据与人工决策。

| 步骤 | 状态 | 证据 |
|---|---|---|
| 1. 门禁 `npm run ci:check` | ✅ 完成 | exit 0；2127 单元 / 76 冒烟 / 9 项核心评测全过 |
| 2. 版本对齐（scoop ×2 + winget ×4） | ✅ 完成 | 三处清单均为 `1.5.0`，SHA-256 已写入真实 ZIP 值 |
| 3. 便携包构建 | ✅ 完成 | `dist-portable/qling-win-x64.zip`，59 388 878 字节 |
| 4. Git tag + GitHub Release | ⛔ 待执行 | 需要可用 GitHub 凭据 |
| 5. npm 发布 | ⛔ 待执行 | 当前 token 已失效（`npm whoami` 返回 401） |
| 6. Scoop 公共 bucket | ⛔ 待执行 | 需先完成步骤 4（URL 指向 Release 产物） |
| 7. WinGet manifest PR | ⛔ 待执行 | 同上 |
| 8. 文档回填 | ⚠️ 部分 | 分发状态表已按“未发布”如实记录，发布后需再改 |

### 便携包实测

```text
size            59 388 878 字节
sha256          ec4168a4de12937cab5a242c2e95165c9d7aa488e2d170a3c1ea17de36ce8109
qling.exe       qling/1.5.0
runtime/node.exe v22.23.3
qling doctor    pass=15 warn=11 fail=0
```

`validate-packaging` 在 source 与 release 两种模式下均通过：

```text
validate-packaging OK (source 1.5.0; published installer 1.5.0; mode release)
```

### 待执行步骤的阻塞原因

- **npm**：`~/.npmrc` 中的 `//registry.npmjs.org/:_authToken` 已失效，`npm whoami --registry=https://registry.npmjs.org/` 返回 `E401`。需要重新登录后再发布。注意 `.npmrc` 的 `registry` 仍指向 npmmirror 镜像，发布时必须显式加 `--registry=https://registry.npmjs.org/`。
- **GitHub Release / Scoop / WinGet**：本机 `gh` CLI 已卸载，且 git 中原本指向 `gh.exe` 的 credential helper 已失效（现已回落到 `manager`）。打 tag 与建 Release 需要恢复 GitHub 凭据。

### 恢复发布后的顺序

1. 刷新生效 GitHub 凭据 → `git tag v1.5.0 && git push origin v1.5.0`，创建 Release 并上传 `dist-portable/qling-win-x64.zip` 与 `SHA256SUMS`。
2. 重新登录 npm → `npm publish --registry=https://registry.npmjs.org/`，确认 `dist-tags.latest` 为 1.5.0。
3. `npm run sync:scoop-bucket` → 提交到公共 bucket。
4. `npm run sync:winget-sha` → 提交 manifest PR 到 `microsoft/winget-pkgs`。
5. 回填 `README.md`、`README.en.md`、`docs/install.md` 的渠道表，并把本文件的「发布进度」全量改为 ✅。

## 保留边界

- `1.5.0` 的桌面端能力需要 `npm run desktop:build`；npm 包与便携包不含 `desktop/` 运行时目录。
- Computer Use 依赖外部 `cua-driver`，默认关闭。
- 桌面端接管（takeover）只能取消本地等待；远程驱动是否真正停止输入无法由本地确认，界面会如实标注未知状态。
- 源码版本领先于渠道版本时，README 的版本徽章反映的是渠道版本，不是源码版本。
