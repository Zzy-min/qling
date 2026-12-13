import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DesktopGitDiffPayload, DesktopSessionDetail } from "@protocol";
import { InspectorPane } from "./InspectorPane";
import * as diff from "../lib/diff";
import { MarkdownRenderer } from "../lib/markdown";

afterEach(cleanup);

function makeSession(): DesktopSessionDetail {
  return {
    sessionId: "sess",
    name: "Diff Modes",
    title: "Diff Modes",
    workspaceDir: "C:/ws",
    mode: "agent",
    permissionMode: "ask",
    model: "deepseek-flash",
    provider: "deepseek",
    endpoint: "https://api.deepseek.com",
    contextWindow: 100000,
    sessionTokens: 10,
    promptTokens: 5,
    completionTokens: 5,
    turnCount: 1,
    compactionCount: 0,
    runStatus: "idle",
    activeRunId: null,
    recoveryState: null,
    messages: [],
    timeline: [],
    pendingApprovals: [],
    interruptedRunNotice: null,
    toolCount: 3,
  } as unknown as DesktopSessionDetail;
}

function makeDiff(): DesktopGitDiffPayload {
  return {
    isGitRepo: true,
    branch: "main",
    files: [{ relativePath: "src/app.ts", status: "modified", staged: false, additions: 2, deletions: 1 }],
    diffByPath: {
      "src/app.ts": [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -10,2 +10,3 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "+const c = 4;",
      ].join("\n"),
    },
  };
}

function renderPane(overrides: Partial<React.ComponentProps<typeof InspectorPane>> = {}) {
  const props: React.ComponentProps<typeof InspectorPane> = {
    width: 380,
    activeTab: "changes",
    session: makeSession(),
    allPendingApprovals: [],
    gitDiff: makeDiff(),
    onSelectTab: vi.fn(),
    onResolveApproval: vi.fn(),
    onRefreshGitDiff: vi.fn().mockResolvedValue(undefined),
    onOpenFile: vi.fn(),
    onCompact: vi.fn(),
    ...overrides,
  };
  return { ...render(<InspectorPane {...props} />), props };
}

describe("Inspector diff annotation and side-by-side mode", () => {
  it("skips chat-only frames but refreshes timeline, status, callbacks and approvals", () => {
    const reads = vi.fn(() => true);
    const { props, rerender } = renderPane({ gitDiff: { ...makeDiff(), get isGitRepo() { return reads(); } } });
    expect(reads).toHaveBeenCalled();
    reads.mockClear();
    const session = { ...props.session, messages: [...props.session.messages] };
    rerender(<InspectorPane {...props} session={session} />);
    expect(reads).not.toHaveBeenCalled();
    for (const update of [
      { session: { ...session, timeline: [] } },
      { session: { ...session, runStatus: "running" as const } },
      { onSelectTab: vi.fn() },
      { allPendingApprovals: [] },
    ]) {
      reads.mockClear();
      rerender(<InspectorPane {...props} {...update} />);
      expect(reads).toHaveBeenCalled();
      rerender(<InspectorPane {...props} />);
    }
  });

  it("does not parse unchanged diffs when switching views", () => {
    const parse = vi.spyOn(diff, "parseUnifiedDiff");
    try {
      renderPane({ width: 900 });
      fireEvent.click(screen.getByTestId("diff-view-side"));
      expect(screen.getByTestId("inspector-diff-view")).toHaveTextContent("const b = 3;");
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("does not renormalize committed Markdown and matches a cold render across split CRLF", () => {
    const prefix = "已确认".repeat(500) + "\r\n\r\n";
    const view = render(<MarkdownRenderer content={prefix} />);
    const replace = vi.spyOn(String.prototype, "replace");
    let rescanned = false;
    try {
      view.rerender(<MarkdownRenderer content={prefix + "新内容"} />);
      rescanned = replace.mock.contexts.some(value => String(value) === prefix + "新内容");
    } finally {
      replace.mockRestore();
    }
    expect(rescanned).toBe(false);
    let text = prefix;
    for (const part of ["正文\r\n\r", "\n```ts\r", "\nlet x=1;\r\n```\n\n", "[文档](https://example.org)"]) {
      text += part;
      view.rerender(<MarkdownRenderer content={text} />);
      const cold = render(<MarkdownRenderer content={text} />);
      expect(view.container.innerHTML).toBe(cold.container.innerHTML);
      cold.unmount();
    }
  });

  it("keeps a streamed code block mounted as lines arrive and handles blank lines inside fences", () => {
    const start = "intro\n\n```ts\nconst a=1;";
    const { rerender, container } = render(<MarkdownRenderer content={start} />);
    const block = container.querySelector("pre");
    rerender(<MarkdownRenderer content={start + "\n\nconst b=2;\n```\n\n**done**"} />);
    expect(container.querySelector("pre")).toBe(block);
    expect(block?.textContent).toBe("const a=1;\n\nconst b=2;");
    expect(container.querySelector("strong")).toHaveTextContent("done");
    rerender(<MarkdownRenderer content="replacement" />);
    expect(container.textContent).toBe("replacement");
  });
  it("sends the annotated hunk with path and line range to the composer", () => {
    const onAnnotateDiffHunk = vi.fn();
    renderPane({ onAnnotateDiffHunk });

    fireEvent.click(screen.getByTestId("diff-annotate-hunk-src/app.ts-0"));

    expect(onAnnotateDiffHunk).toHaveBeenCalledTimes(1);
    const snippet = onAnnotateDiffHunk.mock.calls[0]![0] as string;
    expect(snippet).toContain("`src/app.ts`");
    expect(snippet).toContain("第 10-12 行");
    expect(snippet).toContain("+const c = 4;");
  });

  it("hides the view toggle in a narrow pane and keeps unified rendering", () => {
    renderPane({ width: 380 });
    expect(screen.queryByTestId("diff-view-side")).toBeNull();
    expect(screen.getByTestId("inspector-diff-view").className).not.toContain("sbs");
  });

  it("offers side-by-side rendering in a wide pane and pairs old/new lines", () => {
    renderPane({ width: 900 });

    fireEvent.click(screen.getByTestId("diff-view-side"));
    const table = screen.getByTestId("inspector-diff-view");
    expect(table.className).toContain("sbs");

    const oldCells = table.querySelectorAll('.codex-diff-sbs-cell[data-side="old"]');
    const newCells = table.querySelectorAll('.codex-diff-sbs-cell[data-side="new"]');
    // 1 context row + 1 replaced row + 1 pure-addition row, each row carrying both columns.
    expect(oldCells).toHaveLength(3);
    expect(newCells).toHaveLength(3);

    const deleted = table.querySelector('.codex-diff-sbs-cell.del');
    expect(deleted?.textContent).toContain("-const b = 2;");
    const added = table.querySelector('.codex-diff-sbs-cell.add');
    expect(added?.textContent).toContain("+const b = 3;");

    fireEvent.click(screen.getByTestId("diff-view-unified"));
    expect(screen.getByTestId("inspector-diff-view").className).not.toContain("sbs");
  });
});
