import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopMissionDetailPayload } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { formatMissionDisplayTitle, MissionCenter } from "./MissionCenter";

it("refreshes the selected mission's controls and audit log on a host event", async () => {
  const queued: DesktopMissionDetailPayload["mission"] = {
    id: "mission-1",
    name: "回归任务",
    description: "验证实时更新",
    sessionId: "session-1",
    status: "queued",
    createdAt: 1,
    updatedAt: 1,
    lastContext: [],
    metrics: { startTime: 1, totalTurns: 0, totalTokens: 0, totalToolCalls: 0 },
  };
  const paused = { ...queued, status: "paused" as const, updatedAt: 2 };
  let detail: DesktopMissionDetailPayload = { mission: queued, events: [] };
  let finishRefresh!: (list: { missions: typeof queued[] }) => void;
  const refresh = new Promise((resolve) => { finishRefresh = resolve; });
  let listRequests = 0;
  const client = {
    rpc: vi.fn(async (method: string) => {
      if (method === "mission.list") return listRequests++ === 0 ? { missions: [queued] } : refresh;
      return detail;
    }),
  } as unknown as DesktopBridgeClient;

  const props = { client, activeSessionId: "session-1", onJumpToSession: vi.fn(), onToast: vi.fn() };
  const { rerender } = render(<MissionCenter {...props} />);
  await screen.findByRole("button", { name: "暂停任务" });
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  detail = {
    mission: paused,
    events: [{ missionId: queued.id, type: "control", timestamp: 2, data: { action: "pause" } }],
  };
  rerender(<MissionCenter {...props} missionSnapshot={[paused]} />);
  await screen.findByRole("button", { name: "恢复执行" });
  expect(screen.getByText("执行日志与状态变迁（1 条）")).toBeInTheDocument();
  await act(async () => { finishRefresh({ missions: [queued] }); });
  expect(screen.getByRole("button", { name: "恢复执行" })).toBeInTheDocument();
});

it("formats raw mission IDs into readable titles and groups active before history", async () => {
  expect(
    formatMissionDisplayTitle({ name: "mission-1795803212502", description: "夜间全量回归测试并生成摘要报告\n补充细节" }),
  ).toBe("夜间全量回归测试并生成摘要报告");

  const now = Date.now();
  const activeMission: DesktopMissionDetailPayload["mission"] = {
    id: "mission-1795803212502",
    name: "mission-1795803212502",
    description: "夜间全量回归测试并生成摘要报告",
    sessionId: "s-active",
    status: "running",
    createdAt: now - 60_000,
    updatedAt: now - 5_000,
    lastContext: [],
    metrics: { startTime: now - 60_000, totalTurns: 2, totalTokens: 1200, totalToolCalls: 4 },
  };
  const doneMission: DesktopMissionDetailPayload["mission"] = {
    id: "mission-1795800000001",
    name: "依赖安全审计巡检",
    description: "扫描供应链依赖并输出高风险清单",
    sessionId: "s-done",
    status: "succeeded",
    createdAt: now - 600_000,
    updatedAt: now - 1_000,
    lastContext: [],
    metrics: { startTime: now - 600_000, totalTurns: 4, totalTokens: 3200, totalToolCalls: 8 },
  };

  const client = {
    rpc: vi.fn(async (method: string) => {
      if (method === "mission.list") return { missions: [doneMission, activeMission] };
      return { mission: activeMission, events: [] };
    }),
  } as unknown as DesktopBridgeClient;

  render(<MissionCenter client={client} activeSessionId="s-active" onJumpToSession={vi.fn()} onToast={vi.fn()} />);
  const activeRow = await screen.findByTestId("mission-item-mission-1795803212502");
  const doneRow = screen.getByTestId("mission-item-mission-1795800000001");
  expect(activeRow.textContent).toContain("夜间全量回归测试并生成摘要报告");
  expect(screen.getByTestId("mission-group-active")).toBeInTheDocument();
  expect(screen.getByTestId("mission-group-history")).toBeInTheDocument();
  expect(activeRow.compareDocumentPosition(doneRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
