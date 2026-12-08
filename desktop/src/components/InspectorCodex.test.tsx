import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DesktopGitDiffPayload, DesktopSessionDetail } from "@protocol";
import { parseUnifiedDiff } from "../lib/diff";
import { InspectorPane } from "./InspectorPane";

afterEach(cleanup);

function makeSession(overrides: Partial<DesktopSessionDetail> = {}): DesktopSessionDetail {
  return {
    sessionId: "sess-codex-right",
    name: "Codex Right Panel",
    title: "Codex Right Panel",
    workspaceDir: "D:\\Projects\\Active\\AI\\qling",
    mode: "agent",
    permissionMode: "ask",
    model: "deepseek-flash",
    provider: "deepseek",
    endpoint: "https://api.deepseek.com",
    contextWindow: 100000,
    sessionTokens: 70000,
    promptTokens: 50000,
    completionTokens: 20000,
    turnCount: 4,
    compactionCount: 1,
    runStatus: "idle",
    activeRunId: null,
    recoveryState: null,
    messages: [],
    timeline: [],
    pendingApprovals: [],
    interruptedRunNotice: null,
    toolCount: 14,
    ...overrides,
  };
}

function makeDiff(): DesktopGitDiffPayload {
  return {
    isGitRepo: true,
    branch: "feat/sidebar",
    files: [
      { relativePath: "src/app.ts", status: "modified", staged: false, additions: 2, deletions: 1 },
      { relativePath: "src/utils/helper.ts", status: "added", staged: false, additions: 3, deletions: 0 },
      { relativePath: "README.md", status: "modified", staged: false, additions: 1, deletions: 0 },
    ],
    diffByPath: {
      "src/app.ts": [
        "diff --git a/src/app.ts b/src/app.ts",
        "index 1111111..2222222 100644",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -10,3 +10,4 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "+const c = 4;",
      ].join("\n"),
      "src/utils/helper.ts": "@@ -0,0 +1,2 @@\n+export const ok = true;\n+export const v = 2;\n",
      "README.md": "@@ -1,1 +1,2 @@\n # Title\n+Updated\n",
    },
  };
}

describe("Codex-style Right InspectorPane", () => {
  it("parses unified diff line numbers accurately and marks file headers as meta", () => {
    const parsed = parseUnifiedDiff(makeDiff().diffByPath["src/app.ts"]);
    expect(parsed.filter((l) => l.isMeta)).toHaveLength(4);
    const hunk = parsed.find((l) => l.text.startsWith("@@"));
    expect(hunk?.isMeta).toBe(false);
    const ctxLine = parsed.find((l) => l.text === " const a = 1;");
    expect(ctxLine?.oldLine).toBe(10);
    expect(ctxLine?.newLine).toBe(10);
    const delLine = parsed.find((l) => l.kind === "del");
    expect(delLine?.oldLine).toBe(11);
    expect(delLine?.newLine).toBeNull();
    const addLines = parsed.filter((l) => l.kind === "add");
    expect(addLines[0].oldLine).toBeNull();
    expect(addLines[0].newLine).toBe(11);
    expect(addLines[1].newLine).toBe(12);
  });

  it("renders Codex diff review accordion with aggregate stats, line numbers, filter, collapse, and preview callbacks", () => {
    const onSelectDocument = vi.fn();
    const onOpenFile = vi.fn();
    const onResizeWidth = vi.fn();
    const onClose = vi.fn();

    render(
      <InspectorPane
        width={380}
        activeTab="changes"
        onSelectTab={vi.fn()}
        session={makeSession()}
        allPendingApprovals={[]}
        gitDiff={makeDiff()}
        onResolveApproval={vi.fn(async () => {})}
        onRefreshGitDiff={vi.fn(async () => {})}
        onOpenFile={onOpenFile}
        onCompact={vi.fn(async () => {})}
        onSelectDocument={onSelectDocument}
        onResizeWidth={onResizeWidth}
        onClose={onClose}
      />
    );

    expect(screen.getByTestId("diff-summary-counts").textContent).toContain("3 个文件");
    expect(screen.getByText("+6")).toBeTruthy();
    expect(screen.getAllByText("-1").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("app.ts")).toBeTruthy();

    // Line-number gutter rendered & boilerplate `diff --git` suppressed
    expect(screen.queryByText(/diff --git/)).toBeNull();
    expect(screen.getAllByTestId("inspector-diff-view").length).toBe(3);

    // Filter files by query
    fireEvent.change(screen.getByTestId("diff-file-filter-input"), { target: { value: "helper" } });
    expect(screen.queryByTestId("diff-file-card-src/app.ts")).toBeNull();
    expect(screen.getByTestId("diff-file-card-src/utils/helper.ts")).toBeTruthy();

    // Collapse all hides diff table
    fireEvent.click(screen.getByTestId("diff-expand-all-toggle"));
    expect(screen.queryByTestId("inspector-diff-view")).toBeNull();

    // Document preview and Files workspace callbacks
    fireEvent.click(screen.getByTestId("diff-preview-doc-src/utils/helper.ts"));
    expect(onSelectDocument).toHaveBeenCalledWith("src/utils/helper.ts");
    fireEvent.click(screen.getByTestId("diff-open-file-src/utils/helper.ts"));
    expect(onOpenFile).toHaveBeenCalledWith("src/utils/helper.ts");

    // Top chrome expand & close buttons
    fireEvent.click(screen.getByTestId("inspector-expand-width"));
    expect(onResizeWidth).toHaveBeenCalledWith(675);
    fireEvent.click(screen.getByTestId("inspector-close-btn"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders Context visual usage meter and triggers compaction", () => {
    const onCompact = vi.fn(async () => {});
    render(
      <InspectorPane
        width={380}
        activeTab="context"
        onSelectTab={vi.fn()}
        session={makeSession()}
        allPendingApprovals={[]}
        gitDiff={null}
        onResolveApproval={vi.fn(async () => {})}
        onRefreshGitDiff={vi.fn(async () => {})}
        onOpenFile={vi.fn()}
        onCompact={onCompact}
      />
    );

    const meter = screen.getByTestId("context-usage-meter");
    expect(meter.textContent).toContain("70%");
    fireEvent.click(screen.getByTestId("context-compact-btn"));
    expect(onCompact).toHaveBeenCalledTimes(1);
  });
});
