import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopSessionDetail, DesktopTimelineNode } from "@protocol";
import { InspectorPane } from "./InspectorPane";

it("exposes older positioned pages and bounds the rendered rows for a 400-event timeline", () => {
  const timeline = Array.from({ length: 400 }, (_, index): DesktopTimelineNode => ({
    id: String(index), sessionId: "s", runId: "r", title: `步骤 ${index}`,
    status: "succeeded", kind: "tool", startedAt: 1,
  }));
  const session = { sessionId: "s", timeline, pendingApprovals: [] } as unknown as DesktopSessionDetail;
  render(
    <InspectorPane
      width={360} activeTab="timeline" session={session} allPendingApprovals={[]} gitDiff={null}
      onSelectTab={vi.fn()} onResolveApproval={vi.fn()} onRefreshGitDiff={vi.fn()}
      onOpenFile={vi.fn()} onCompact={vi.fn()}
    />
  );
  expect(screen.getAllByTestId("timeline-node-succeeded")).toHaveLength(120);
  expect(screen.getByText("步骤 399")).toBeInTheDocument();
  const older = screen.getByRole("button", { name: "更早记录" });
  fireEvent.click(older);
  expect(screen.getAllByTestId("timeline-node-succeeded")).toHaveLength(120);
  expect(screen.getByText("步骤 279")).toBeInTheDocument();
  fireEvent.click(older);
  fireEvent.click(older);
  expect(older).toBeDisabled();
  expect(screen.getAllByTestId("timeline-node-succeeded")).toHaveLength(40);
  expect(screen.getByText("步骤 0")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
  expect(screen.getByText("步骤 399")).toBeInTheDocument();
});
