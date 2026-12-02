# Qling Phase A + B 实施计划

- **关联 Spec**: [2026-12-02-qling-phase-ab-wiring-security-spec.md](../specs/2026-12-02-qling-phase-ab-wiring-security-spec.md)

## 实施步骤
1. **Phase B 安全替换**：重写 `src/mcp/code-execution-bridge.ts`（`node --permission` 子进程替换 `node:vm`），升级 `src/guard/mxc-sandbox-adapter.ts` 与 `sandbox-driver.ts`（`wxc-exec` + 容器回退），增强 `src/daemon-security.ts` / `daemon.ts` / `dashboard-server.ts`（`isAllowedLoopbackOrigin` + challenge HMAC）。
2. **Phase A 纵向贯通**：依次接入 `tools/bash.ts`、`tools/index.ts`、`agent-loop.ts`、`tools/subtask.ts`、`daemon.ts`、`commands/skill.ts`、`computer-use/controller.ts` + `schema.ts` 与 `desktop/src/App.tsx`。
3. **测试与门禁**：新增 `tests/unit/phase-ab-wiring-security.test.mjs`（静态 0 孤岛审计 + `node --permission` 红队防逃逸 + Origin/Challenge + AgentLoop 计费/急停 + `/skill approve`），跑通全量验证并推送 `origin/main` 验收 CI。
