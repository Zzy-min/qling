import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DesktopApprovalItem } from "@protocol";
import { ApprovalCard } from "./ApprovalCard";

afterEach(cleanup);

function makeApproval(overrides: Partial<DesktopApprovalItem> = {}): DesktopApprovalItem {
  return {
    requestId: "req-1",
    sessionId: "sess-1",
    runId: "run-1",
    toolName: "bash",
    arguments: { command: "npm test" },
    argSummary: "npm test",
    reason: "需要确认",
    riskLevel: "medium",
    timestamp: Date.now(),
    status: "pending",
    ...overrides,
  };
}

describe("ApprovalCard session allowance", () => {
  it("offers a session-scoped approval for medium risk", async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    render(<ApprovalCard approval={makeApproval()} onResolve={onResolve} />);

    fireEvent.click(screen.getByTestId("approval-allow-session-req-1"));
    expect(onResolve).toHaveBeenCalledWith("req-1", "allow_session");
  });

  it("keeps high-risk approvals one-shot", () => {
    render(<ApprovalCard approval={makeApproval({ riskLevel: "high" })} onResolve={vi.fn()} />);
    expect(screen.queryByTestId("approval-allow-session-req-1")).toBeNull();
    expect(screen.getByTestId("approval-allow-req-1")).toBeInTheDocument();
  });
});
