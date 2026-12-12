# 本地模块版安装与回滚

默认 `npm run build` 在 `dist-modules/` 生成六个独立目录，同时保留 `dist/` 供开发、测试和便携构建使用。
这两个目录会在重新构建时清理，请勿手工存入数据。仓库根目录直接运行 `npm pack` 仍是兼容全量布局。

- `npm run pack:modules` 在 `artifacts/modules-*` 生成常规包，安装时需要第三方依赖来源。
- `npm run pack:offline` 在 `artifacts/offline-*` 生成同平台离线包。构建机必须已安装完整且可信的依赖并能加载 better-sqlite3。
  只在相同操作系统、CPU、Node 主版本和原生 ABI 下使用，不能跨平台复制。

最后一行是本次产物目录。六个 tgz 未发布至 npm，不要混用不同构建。

以下为 **离线包** 的 PowerShell 示例。先在新的隔离目录操作，避免替换已有全局安装：

```powershell
$packages = Read-Host '粘贴构建输出目录的绝对路径'
$install = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("qling-local-" + [guid]::NewGuid()))
$core = Get-ChildItem -LiteralPath $packages -Filter '*.tgz' | Where-Object Name -Match '^qlingzzy-qling-[0-9]'
if (@($core).Count -ne 1) { throw '请指定单次构建的模块目录' }
npm.cmd install --prefix $install.FullName --offline --ignore-scripts --no-audit --no-fund $core.FullName
if ($LASTEXITCODE) { throw '离线安装失败；请检查构建类型、平台及 Node 版本' }
& (Join-Path $install.FullName 'node_modules/.bin/qling.cmd') --version
```

按需添加插件，例如在同一 PowerShell 中安装 Dashboard：

```powershell
$addon = Get-ChildItem -LiteralPath $packages -Filter 'qlingzzy-qling-dashboard-*.tgz'
npm.cmd install --prefix $install.FullName --offline --ignore-scripts --no-audit --no-fund $addon.FullName
if ($LASTEXITCODE) { throw '扩展未安装' }
& (Join-Path $install.FullName 'node_modules/.bin/qling.cmd') dashboard start
```

| 包后缀 | 提供内容 |
| --- | --- |
| 无 | CLI、全屏 TUI、控制台、Agent、权限、Desktop Host、MCP 客户端 |
| dashboard | 本地工作台服务和静态页面 |
| channels | Telegram、Slack、飞书等外部通道；凭据单独配置 |
| documents | 文档引擎与结构解析，二进制格式仍需 Python 环境 |
| computer-use | 操作控制器；仍需显式启用和独立的 CUA 驱动 |
| eval | 评测 SDK；安装时同时提供同版 computer-use 包用于基准测试 |

在仓库根目录可复验空缓存安装：`npm.cmd run check:offline -- $core.FullName`；
全套使用 `$all = (Get-ChildItem -LiteralPath $packages -Filter '*.tgz').FullName` 后执行
`npm.cmd run check:offline -- @all`。测试使用临时目录、独立 npm 缓存，禁止联网安装和依赖生命周期脚本。

扩展为进程内 ESM 包，不是独立 MCP 服务。只安装可信构建。
包内不含 Electron、浏览器、模型、凭据或外部驱动。桌面应用仍从源码运行 `npm run desktop:build` 后使用原桌面启动入口。
回滚时停止隔离目录的进程，恢复使用原安装命令即可。SDK 调整见 [SDK 迁移说明](sdk.md)。
