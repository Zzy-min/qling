import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSessionDetail } from "@protocol";
import { InspectorPane } from "./InspectorPane";

afterEach(() => {
  cleanup();
});

function makeSession(): DesktopSessionDetail {
  return {
    sessionId: "sess-replay-1",
    name: "Replay Test",
    title: "Replay Test",
    workspaceDir: "D:\\Projects\\Active\\AI\\qling",
    mode: "agent",
    permissionMode: "ask",
    model: "deepseek-flash",
    provider: "deepseek",
    endpoint: "https://api.deepseek.com",
    contextWindow: 128000,
    sessionTokens: 1200,
    promptTokens: 800,
    completionTokens: 400,
    turnCount: 1,
    compactionCount: 0,
    runStatus: "failed",
    activeRunId: "run-1",
    recoveryState: null,
    messages: [],
    timeline: [
      {
        id: "n1",
        sessionId: "sess-replay-1",
        runId: "run-1",
        title: "规划任务",
        status: "succeeded",
        kind: "plan",
        startedAt: Date.now() - 3000,
      },
      {
        id: "n2",
        sessionId: "sess-replay-1",
        runId: "run-1",
        title: "bash",
        status: "failed",
        kind: "tool",
        toolName: "bash",
        inputSummary: "npm test --token sk-secret-99999999",
        errorReason: "exit code 1",
        startedAt: Date.now() - 1000,
      },
    ],
    pendingApprovals: [],
    interruptedRunNotice: null,
    toolCount: 12,
  };
}

describe("InspectorPane GUI 4.0: 3-level disclosure, read-only replay, and sanitized export", () => {
  it("switches between L1 overview, L2 read-only replay, and L3 sanitized diagnostics export", async () => {
    const user = userEvent.setup();
    const exported: Array<{ name: string; content: string }> = [];

    render(
      <InspectorPane
        width={360}
        activeTab="timeline"
        onSelectTab={vi.fn()}
        session={makeSession()}
        allPendingApprovals={[]}
        gitDiff={null}
        onResolveApproval={vi.fn(async () => {})}
        onRefreshGitDiff={vi.fn(async () => {})}
        onOpenFile={vi.fn()}
        onCompact={vi.fn(async () => {})}
        onExportDiagnostics={async (name, content) => {
          exported.push({ name, content });
        }}
      />
    );

    // L1 Overview
    await user.click(screen.getByTestId("inspector-level-l1"));
    expect(screen.getByTestId("inspector-overview-l1")).toBeInTheDocument();
    expect(screen.getByText(/定位首个异常/)).toBeInTheDocument();

    // Jump to error activates L2 read-only replay on step 2/2
    await user.click(screen.getByText(/定位首个异常/));
    expect(screen.getByTestId("execution-replay-bar")).toHaveTextContent("只读回放 2 / 2");
    await user.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByTestId("execution-replay-bar")).toHaveTextContent("只读回放 1 / 2");

    // L3 Technical & Sanitized Export redacts sk-secret
    await user.click(screen.getByTestId("inspector-level-l3"));
    expect(screen.getByTestId("inspector-technical-l3")).toBeInTheDocument();
    await user.click(screen.getByTestId("export-diagnostics-btn"));
    expect(exported.length).toBe(1);
    expect(exported[0].content).not.toContain("sk-secret-99999999");
    expect(exported[0].content).toContain("[REDACTED]");
  });
});
