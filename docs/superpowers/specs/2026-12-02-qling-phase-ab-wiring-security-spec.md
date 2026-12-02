# Qling Phase A + B Spec: 纵向贯通（8→0 孤岛）与真实安全加固

- **日期**: 2026-12-02
- **状态**: 已批准执行
- **基线提交**: `a82a0f4`（版本号保持 `1.5.0` 不变）
- **目标**: 按照《轻灵 Qling 终极演进总纲》第一批（Phase A + Phase B），消灭全部 8 个新模块孤岛并拆掉 `node:vm` 逃逸、MXC 探测错位与本地网关无 Origin/挑战签名等安全隐患。

---

## Phase B · 真实安全替换

1. **废弃 `node:vm`，改用 `node --permission` 隔离进程沙箱**（`src/mcp/code-execution-bridge.ts`）
   - 通过 `spawn(process.execPath, ["--permission", "-e", ...])` 启动独立子进程，不传 `--allow-fs-read` / `--allow-fs-write` / `--allow-child-process`，且环境变量仅保留 `NODE_ENV=qling-mcp-sandbox`（0 宿主机密钥）。
   - 子进程与宿主机通过 stdin/stdout NDJSON 桥接 `mcp.call()`，宿主机执行 `KillSwitch`、`allowedTools` 与 `maxCalls` 校验。

2. **MXC / 容器多后端探测与执行规范**（`src/guard/mxc-sandbox-adapter.ts` + `src/guard/sandbox-driver.ts`）
   - `detectMxcRuntime()` 优先探测微软 GA 官方执行器 `wxc-exec.exe` / `wxc-exec`，其次 `mxc.exe` / `mxc`。
   - 新增 `detectOsContainerRuntime()` 支持 `docker` / `bwrap` / `sandbox-exec` 用于 `docker-microvm` 驱动，并在 `buildMxcLaunchSpec()` 生成对应 CLI 参数。

3. **防 ClawJacked 本地网关安全加固**（`src/daemon-security.ts` + `src/daemon.ts` + `src/dashboard-server.ts`）
   - `isAllowedLoopbackOrigin()` 严格放行无 `Origin`（CLI）及 `127.0.0.1`/`localhost`/`[::1]`，拦截跨站 `Origin`（`403 DAEMON_FORBIDDEN_ORIGIN`）。
   - 提供 `createGatewayChallenge()` / `verifyGatewayChallengeResponse()`（HMAC-SHA256 + `timingSafeEqual`）及 Daemon `POST /auth/challenge`。

---

## Phase A · 纵向贯通（8 → 0 孤岛）

| 原孤岛/半接线模块 | 纵向接入主干点 |
| :--- | :--- |
| `src/guard/sandbox-runtime.ts` | `src/tools/bash.ts`（KillSwitch 门禁 + OS 容器启用时通过 `IsolatedSandboxRuntime` 启动并释放出站代理） |
| `src/mcp/code-execution-bridge.ts` | `src/tools/index.ts`（注册并调度 `mcp_code_exec` 工具） |
| `src/metrics/task-cost-ledger.ts` & `src/session/durable-event-log.ts` | `src/agent-loop.ts`（每轮检查 `KillSwitch`、记账 `TaskCostLedger`、暴露 `getTaskCostSummary()` / `exportCostOtelAttributes()`、可选 `QLING_DURABLE_EVENT_LOG=1`） |
| `src/agent/swarm-executor.ts` | `src/tools/subtask.ts`（支持 `swarm_nodes` DAG 波次并发执行） |
| `src/session/heartbeat-runner.ts` & `durable-temporal-adapter.ts` & `channels/registry.ts` | `src/daemon.ts`（接入 `HeartbeatRunner`、`TemporalDurableAdapter` 与 `POST /channels/approval-callback`） |
| `src/skills/draft-approval.ts` | `src/commands/skill.ts`（`/skill drafts` 与 `/skill approve <name>`） |
| `src/computer-use/batch-act.ts` | `src/computer-use/controller.ts` & `schema.ts`（放宽 `steps` 至 64 步并接入 `KillSwitch` / `executeBatchAct`） |
| `desktop/src/components/GovernancePanel.tsx` | `desktop/src/App.tsx`（在 `approvals` 视图挂载，支持急停开关与 A2UI 审批卡片） |
