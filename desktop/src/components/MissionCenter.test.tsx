import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopMissionDetailPayload } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { MissionCenter } from "./MissionCenter";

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
