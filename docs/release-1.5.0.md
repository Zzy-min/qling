# 1.5.0 发布状态与待办

2026-12-02，`main` 源码版本为 **1.5.0**。`v1.5.0` 已发布到 GitHub Release、公共 Scoop bucket 与 WinGet 官方源；**仅 npm 仍待发布**。

## 当前分发状态

| 渠道 | 状态 | 证据 |
|---|---|---|
| 源码 `main` | **`1.5.0`** | `node dist/index.js --version` → `qling/1.5.0` |
| Git tag / GitHub Release | **`v1.5.0`** | [Release `v1.5.0`](https://github.com/Zzy-min/qling/releases/tag/v1.5.0)（含 ZIP / TGZ / `SHA256SUMS` / `portable-meta.json`） |
| 公共 `Zzy-min/scoop-qling` | **`1.5.0`** | `bucket/qling.json` / `qling.json` 与 Release ZIP 哈希 `a7bc99b7...` 一致 |
| WinGet 官方源 | 已收录 **`1.3.1`**、**`1.4.1`** 与 **`1.5.0`** | [PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170) 已合并发布（`manifests/z/Zzy-min/qling/1.5.0`） |
| npm `@qlingzzy/qling` | **`1.4.1`**（`latest`）；**1.5.0 待发布** | `npm view @qlingzzy/qling dist-tags --registry=https://registry.npmjs.org/`（当前 token E401，需先 `npm login`） |

本仓库内 `packaging/scoop/qling.json`、`packaging/scoop-bucket/qling.json`、`packaging/winget/Zzy-min.qling.yaml` 与 `packaging/winget/manifests/Zzy-min/qling/1.5.0/` 均已对齐 `1.5.0` 与真实 ZIP 哈希。`npm run validate:packaging` 输出：

```text
validate-packaging OK (source 1.5.0; published installer 1.5.0; mode source)
```

## 1.5.0 的内容

完整条目见 [CHANGELOG](../CHANGELOG.md)。要点：

- Qling Desktop 原生桌面工作台（Electron + React）：Codex 风格双侧边栏、Diff 审查手风琴、时间线、内置文档阅读器与内置浏览器。
- Computer Use v3：动作内联 `auto_capture`、多步 `batch` 宏、非抢焦窗口恢复、`vision_analyze`，以及后台实时画中画与虚拟光标回显。
- 长难任务结果判定 v3 与效率守卫 v2：按 `coding` / `computer_use` / `research` / `document` 分域核验完工证据，含 OOXML/PDF/图片结构完整性校验。
- 智能模型选择器与凭据感知路由（对标 Codex Router），以及 `agent` / `plan` / `auto` / `turbo` 模式自动记忆。
- 全厂商最新模型目录更新；Mistral AI / Vibe Code 专项支持；Grok 账号代理链路修复。

## 发布进度

`1.5.0` 已发布到 GitHub Release、公共 Scoop bucket 与 WinGet 官方源。仅 npm 仍待执行。

| 步骤 | 状态 | 证据 |
|---|---|---|
| 1. 门禁 `npm run ci:check` | ✅ 完成 | exit 0；单元 + 冒烟 + 评测全过（CI 同步覆盖 Desktop） |
| 2. 版本对齐（scoop ×2 + winget ×4） | ✅ 完成 | 全部 `1.5.0`，SHA-256 为重建后真实 ZIP 值 |
| 3. 便携包构建 | ✅ 完成 | 59 389 776 字节，实测 `qling/1.5.0` |
| 4. 产物打包（ZIP + TGZ + SHA256SUMS） | ✅ 完成 | 见下方「发布产物」 |
| 5. 推送 `main` | ✅ 完成 | 远端 CI 双平台 success |
| 6. Git tag + GitHub Release | ✅ 完成 | [`v1.5.0`](https://github.com/Zzy-min/qling/releases/tag/v1.5.0)，四个资产均已上传并校验 |
| 7. Scoop 公共 bucket | ✅ 完成 | `Zzy-min/scoop-qling` 已是 `1.5.0`，hash 与 Release ZIP 一致 |
| 8. WinGet manifest PR | ✅ 已合并并发布 | [PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170)（Publish Pipeline 已成功，官方源已收录 `1.5.0`） |
| 9. npm 发布 | ⛔ 待执行 | 需先 `npm login`（当前 token E401） |
| 10. 文档回填 | ✅ 完成 | README ×2、`docs/install.md` 与本文件已按真实渠道状态更新 |

### 发布产物

全部位于 `dist-portable/`（`.gitignore` 已排除 `*.tgz` 与 `dist-portable/`）：

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `qling-win-x64.zip` | 59 389 776 | `a7bc99b7a1923ae01f6b07efc46a8a7b90f737a37e5d2a621bc9ac6e4d3a64c7` |
| `qlingzzy-qling-1.5.0.tgz` | 1 338 114 | `9d0d9e4ef32aefe01e1e9ace325849a471a818be6903765a7224d4d6eea71520` |
| `SHA256SUMS` | 174 | 上述两条摘要 |
| `portable-meta.json` | 329 | 构建元数据（版本、Node 版本、时间戳） |

两个资产均已从 Release 下载回来重算哈希并与 `SHA256SUMS` 比对，结果一致。

### 首次发布后发现的进程崩溃修复

首次构建并发布后，远端 CI 在 `ffa104a` 与 `170a48e` 两次失败，根因相同：

```text
ENOENT: no such file or directory, scandir '/tmp/qling-fi-*/sessions'
  at SessionRegistry.list → DesktopSessionSupervisor.listSessions → broadcastSessionList
```

`broadcastSessionList` 在三处用裸 `void` 调度（审批请求、审批结果、`chat.run_started`）。它读会话目录，目录不可读时 promise 拒绝，裸 `void` 让该拒绝成为未处理拒绝，可直接终止进程。

修复（提交 `41b6678`）：

- 所有非 await 调用改走 `scheduleSessionListBroadcast()`，内部附加 `catch`。
- 新增 `listSessionsSafely()`，广播路径在 fs 报错时降级为空列表；显式 `session.list` RPC 仍用 `listSessions()` 如实报错。

回归测试把 `<stateDir>/sessions` 换成普通文件，使 `SessionRegistry.list` 确定性失败（EEXIST/ENOTDIR），再驱动 `chat.send` 断言无 `unhandledRejection`。已验证该测试在修复前失败、修复后通过。

因为 ZIP 字节变了，所有清单哈希随之重写（提交 `2363a5c`），Release 资产、Scoop bucket 与 WinGet PR 都已按新值更新。

### 便携包实测

```text
size             59 389 776 字节
sha256           a7bc99b7a1923ae01f6b07efc46a8a7b90f737a37e5d2a621bc9ac6e4d3a64c7
qling.exe        qling/1.5.0
runtime/node.exe v22.23.3
qling doctor     pass=15 warn=11 fail=0
npm TGZ 内容     不含 package/desktop/（符合 files 白名单预期）
```

`validate-packaging` 在 source 与 release 两种模式下均通过，`winget validate` 通过：

```text
validate-packaging OK (source 1.5.0; published installer 1.5.0; mode release)
winget validate: 清单验证成功
```

### 剩余两项的环境问题

- **git 推送**：`git credential-manager` 中无缓存 GitHub 凭据时会弹窗等待交互，非交互环境下永久挂起。现已改为让 git 使用 `gh auth git-credential`（`gh` 2.106.0，凭据存 keyring），推送不再弹窗。
- **npm**：`~/.npmrc` 的 `//registry.npmjs.org/:_authToken` 已失效，`npm whoami` 返回 `E401`，需 `npm login`。`.npmrc` 的 `registry` 指向 npmmirror 镜像，发布必须显式加 `--registry=https://registry.npmjs.org/`。

### 剩余步骤

```bash
# npm（先 npm login）
npm publish --registry=https://registry.npmjs.org/
npm view @qlingzzy/qling dist-tags --registry=https://registry.npmjs.org/

# 发布完成后把 README.md、README.en.md、docs/install.md 与本文件中的 npm 状态改为 1.5.0
```



## 保留边界

- `1.5.0` 的桌面端能力需要 `npm run desktop:build`；npm 包与便携包不含 `desktop/` 运行时目录。
- Computer Use 依赖外部 `cua-driver`，默认关闭。
- 桌面端接管（takeover）只能取消本地等待；远程驱动是否真正停止输入无法由本地确认，界面会如实标注未知状态。
- 源码版本领先于渠道版本时，README 的版本徽章反映的是渠道版本，不是源码版本。
