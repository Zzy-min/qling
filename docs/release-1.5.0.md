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

本地构建、清单准备与产物打包**已全部完成**。剩余的推送与渠道发布交由维护者手动执行。

| 步骤 | 状态 | 证据 |
|---|---|---|
| 1. 门禁 `npm run ci:check` | ✅ 完成 | exit 0；2127 单元 / 76 冒烟 / 9 项核心评测全过 |
| 2. 版本对齐（scoop ×2 + winget ×4） | ✅ 完成 | 三处清单均为 `1.5.0`，SHA-256 已写入真实 ZIP 值 |
| 3. 便携包构建 | ✅ 完成 | `dist-portable/qling-win-x64.zip`，59 388 878 字节 |
| 4. 产物打包（ZIP + TGZ + SHA256SUMS） | ✅ 完成 | 见下方「发布产物」 |
| 5. 推送到 `origin/main` | ⛔ 待手动执行 | 提交 `18b24e6` 已在本地，未推送 |
| 6. Git tag + GitHub Release | ⛔ 待手动执行 | 需先完成步骤 5 |
| 7. npm 发布 | ⛔ 待手动执行 | 当前 token 已失效（`npm whoami` 返回 401） |
| 8. Scoop 公共 bucket | ⛔ 待手动执行 | 需先完成步骤 6（URL 指向 Release 产物） |
| 9. WinGet manifest PR | ⛔ 待手动执行 | 同上 |
| 10. 文档回填 | ⚠️ 部分 | 分发状态表已按“未发布”如实记录，发布后需再改 |

### 发布产物

全部位于 `dist-portable/`（已在 `.gitignore` 中排除 `*.tgz` 与 `dist-portable/`）：

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `qling-win-x64.zip` | 59 388 878 | `ec4168a4de12937cab5a242c2e95165c9d7aa488e2d170a3c1ea17de36ce8109` |
| `qlingzzy-qling-1.5.0.tgz` | 1 337 333 | `9b33c09ae3d99978eb99b2850c913357d86797e8b73e5e6da304916b9f6d445e` |
| `SHA256SUMS` | — | 上述两条摘要 |
| `portable-meta.json` | 329 | 构建元数据（版本、Node 版本、时间戳） |

### 便携包实测

```text
size             59 388 878 字节
sha256           ec4168a4de12937cab5a242c2e95165c9d7aa488e2d170a3c1ea17de36ce8109
qling.exe        qling/1.5.0
runtime/node.exe v22.23.3
qling doctor     pass=15 warn=11 fail=0
npm TGZ 内容     不含 package/desktop/（符合 files 白名单预期）
```

`validate-packaging` 在 source 与 release 两种模式下均通过：

```text
validate-packaging OK (source 1.5.0; published installer 1.5.0; mode release)
```

### 阻塞原因（已知环境问题）

- **git 推送**：`git credential-manager` 中没有缓存 GitHub 凭据，推送会弹窗等待交互授权；在非交互环境下会永久挂起。`GCM_INTERACTIVE=never` 时直接报 `Cannot prompt because user interactivity has been disabled`。执行 `git push` 时需在弹出的窗口完成一次浏览器授权。
- **npm**：`~/.npmrc` 中的 `//registry.npmjs.org/:_authToken` 已失效，`npm whoami --registry=https://registry.npmjs.org/` 返回 `E401`。需重新 `npm login`。注意 `.npmrc` 的 `registry` 指向 npmmirror 镜像，发布时必须显式加 `--registry=https://registry.npmjs.org/`。
- **GitHub Release / Scoop / WinGet**：本机 `gh` CLI 已卸载。原 `credential.https://github.com.helper` 指向已不存在的 `gh.exe`，已被移除并回落到系统级 `manager`。如需用 CLI 操作，先重新安装 `gh` 并 `gh auth login`。

### 手动执行顺序

```bash
# 1. 推送（会弹窗授权一次）
git push origin main

# 2. 打 tag 并建 Release，上传 ZIP / TGZ / SHA256SUMS
git tag v1.5.0
git push origin v1.5.0
gh release create v1.5.0 \
  dist-portable/qling-win-x64.zip \
  dist-portable/qlingzzy-qling-1.5.0.tgz \
  dist-portable/SHA256SUMS \
  dist-portable/portable-meta.json \
  --title "Qling 1.5.0" --notes-file CHANGELOG.md

# 3. npm（先 npm login；必须显式指定 registry）
npm publish --registry=https://registry.npmjs.org/
npm view @qlingzzy/qling dist-tags --registry=https://registry.npmjs.org/

# 4. Scoop
npm run sync:scoop-bucket    # 然后提交到 Zzy-min/scoop-qling

# 5. WinGet
npm run sync:winget-sha      # 然后向 microsoft/winget-pkgs 提 manifest PR
```

最后回填 `README.md`、`README.en.md`、`docs/install.md` 的渠道表，并把上表的 ⛔ 全部改为 ✅。


## 保留边界

- `1.5.0` 的桌面端能力需要 `npm run desktop:build`；npm 包与便携包不含 `desktop/` 运行时目录。
- Computer Use 依赖外部 `cua-driver`，默认关闭。
- 桌面端接管（takeover）只能取消本地等待；远程驱动是否真正停止输入无法由本地确认，界面会如实标注未知状态。
- 源码版本领先于渠道版本时，README 的版本徽章反映的是渠道版本，不是源码版本。
