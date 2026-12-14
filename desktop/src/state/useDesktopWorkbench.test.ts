import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopEventFrame, DesktopPushEvent, DesktopSessionDetail } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { useDesktopWorkbench } from "./useDesktopWorkbench";

function workbenchFixture() {
  let publish!: (event: DesktopPushEvent) => void;
  const rpc = vi.fn(async (method: string) => method === "app.bootstrap"
    ? { sessions: [], activeSession: { sessionId: "s", activeRunId: "r", messages: [], timeline: [] }, pendingApprovals: [] }
    : { branch: null });
  const client = {
    rpc, setThemeOverlay: async () => {},
    onEvent(listener: typeof publish) { publish = listener; return () => {}; },
    onComposeText: () => () => {},
  } as unknown as DesktopBridgeClient;
  return { ...renderHook(() => useDesktopWorkbench(client)), rpc, publish };
}

it("bounds restored pane sizes and 200 deterministic drag updates", async () => {
  localStorage.setItem("qling.sidebarWidth", "null");
  localStorage.setItem("qling.inspectorWidth", "99999");
  const { result, unmount } = workbenchFixture();
  try {
    await waitFor(() => expect(result.current.activeSession?.sessionId).toBe("s"));
    const check = () => {
      expect(result.current.sidebarWidth).toBeGreaterThanOrEqual(216);
      expect(result.current.sidebarWidth).toBeLessThanOrEqual(360);
      expect(result.current.inspectorWidth).toBeGreaterThanOrEqual(300);
      expect(result.current.inspectorWidth).toBeLessThanOrEqual(Math.max(360, window.innerWidth - 300));
    };
    check();
    for (let i = 0; i < 200; i++) {
      const width = i % 31 ? ((i * 719) % 2100) - 500 : NaN;
      act(() => {
        result.current.updateSidebarWidth(width);
        result.current.updateInspectorWidth(width);
      });
      check();
    }
  } finally {
    unmount();
    localStorage.removeItem("qling.sidebarWidth");
    localStorage.removeItem("qling.inspectorWidth");
  }
});

it("does not request git diffs for reads, but checks writes and unknown side effects", async () => {
  const { rpc, publish, result } = workbenchFixture();
  await waitFor(() => expect(result.current.activeSession?.sessionId).toBe("s"));
  rpc.mockClear();
  const finish = (toolName: string) => publish({
    type: "tool.result", sessionId: "s", runId: "r", assistantMessageId: "a", toolCallId: toolName,
    toolName, output: "", isError: false, durationMs: 1, finishedAt: 2,
    timelineNode: { id: toolName, sessionId: "s", runId: "r", title: toolName, status: "succeeded", kind: "tool", startedAt: 1 },
  });
  await act(async () => { for (const name of ["read", "search", "read_anchored"]) finish(name); });
  expect(rpc.mock.calls.filter(([name]) => name === "workspace.gitDiff")).toHaveLength(0);
  await act(async () => { finish("patch_anchored"); finish("custom_tool"); });
  expect(rpc.mock.calls.filter(([name]) => name === "workspace.gitDiff")).toHaveLength(2);
});

it("coalesces draft edits and saves the latest text on pagehide and unmount", async () => {
  localStorage.removeItem("qling.drafts");
  const { result, unmount } = workbenchFixture();
  await waitFor(() => expect(result.current.activeSession?.sessionId).toBe("s"));
  vi.useFakeTimers();
  try {
    act(() => result.current.setComposerDraft("初"));
    act(() => result.current.setComposerDraft("初稿"));
    expect(localStorage.getItem("qling.drafts")).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    const saved = () => JSON.parse(localStorage.getItem("qling.drafts") ?? "{}").s;
    expect(saved()).toBe("初稿");
    act(() => result.current.setComposerDraft("修改"));
    window.dispatchEvent(new Event("pagehide"));
    expect(saved()).toBe("修改");
    act(() => result.current.setComposerDraft(""));
    unmount();
    expect(saved()).toBeUndefined();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem("qling.drafts");
  }
});

it("keeps the latest selected session when an older load finishes", async () => {
  let finishLoad!: (session: Pick<DesktopSessionDetail, "sessionId">) => void;
  const pending = new Promise((resolve) => { finishLoad = resolve; });
  const rpc = vi.fn(async (method: string) => {
    if (method === "app.bootstrap") {
      return { sessions: [], activeSession: { sessionId: "cached" }, pendingApprovals: [] };
    }
    if (method === "session.load") return pending;
    return { branch: null };
  });
  const client = {
    rpc,
    setThemeOverlay: async () => {},
    onEvent: () => () => {},
    onComposeText: () => () => {},
  } as unknown as DesktopBridgeClient;
  const { result } = renderHook(() => useDesktopWorkbench(client));
  await waitFor(() => expect(result.current.activeSession?.sessionId).toBe("cached"));

  let firstSelection!: Promise<void>;
  act(() => { firstSelection = result.current.selectSession("slow"); });
  await act(() => result.current.selectSession("cached"));
  await act(async () => {
    finishLoad({ sessionId: "slow" });
    await firstSelection;
  });

  expect(rpc).toHaveBeenCalledWith("session.load", { sessionId: "slow" });
  expect(result.current.activeSession?.sessionId).toBe("cached");
});

it("keeps the current run active when stale or duplicate events arrive", async () => {
  let publish!: (event: DesktopPushEvent) => void;
  const client = {
    rpc: async (method: string) => method === "app.bootstrap"
      ? { sessions: [], activeSession: { sessionId: "s", runStatus: "idle", messages: [], timeline: [] }, pendingApprovals: [] }
      : { branch: null },
    setThemeOverlay: async () => {},
    onEvent(listener: typeof publish) { publish = listener; return () => {}; },
    onComposeText: () => () => {},
  } as unknown as DesktopBridgeClient;
  const { result } = renderHook(() => useDesktopWorkbench(client));
  await waitFor(() => expect(result.current.activeSession?.sessionId).toBe("s"));
  const start = (runId: string): DesktopPushEvent => ({
    type: "chat.run_started", sessionId: "s", runId, assistantMessageId: `a-${runId}`, timestamp: 1,
    userMessage: { id: `u-${runId}`, role: "user", content: runId, timestamp: 1 },
  });
  const finish = (runId: string): DesktopPushEvent => ({
    type: "chat.run_finished", sessionId: "s", runId, assistantMessageId: `a-${runId}`,
    status: "succeeded", finalText: `finished ${runId}`,
    sessionTokens: 1, promptTokens: 1, completionTokens: 0, turnCount: 1, timestamp: 2,
  });
  act(() => {
    publish(start("first"));
    publish(finish("first"));
    publish(start("second"));
    publish(start("first"));
    publish(finish("first"));
    publish({ type: "chat.delta", sessionId: "s", runId: "first", assistantMessageId: "a-first", delta: "late", timestamp: 3 });
    publish({ type: "chat.progress", sessionId: "s", runId: "second", assistantMessageId: "a-second", content: "公开说明", timestamp: 4 });
  });
  expect(result.current.activeSession?.activeRunId).toBe("second");
  expect(result.current.activeSession?.runStatus).toBe("queued");
  expect(result.current.activeSession?.messages[1].content).toBe("finished first");
  expect(result.current.activeSession?.messages[3].progressText).toBe("公开说明");
  act(() => publish(finish("second")));
  expect(result.current.activeSession?.activeRunId).toBeNull();
  expect(result.current.activeSession?.runStatus).toBe("succeeded");
});

it.each([0, 1, 2, 3, 4])("bounds snapshot retries and stops on disconnect at backoff %i", async stop => {
  vi.useFakeTimers();
  let publish!: (event: DesktopEventFrame) => void;
  const cursor = (sequence: number) => ({ schemaVersion: 1 as const, hostId: "test", sequence });
  const calls: number[] = [];
  const client = {
    onEvent(listener: typeof publish) { publish = listener; return () => {}; },
    onComposeText: () => () => {},
    setThemeOverlay: async () => {},
    rpc: async (method: string) => {
      if (method !== "app.bootstrap") return {};
      calls.push(Date.now());
      publish({ type: "chat.delta", sessionId: "s", runId: "r", assistantMessageId: "a",
        delta: "gap", timestamp: 1, cursor: cursor(5) });
      return { cursor: cursor(1) };
    },
  } as unknown as DesktopBridgeClient;
  const { result, unmount } = renderHook(() => useDesktopWorkbench(client));
  try {
    const offsets = [0, 60, 180, 420, 900];
    await act(() => vi.advanceTimersByTimeAsync(offsets[stop]));
    if (stop < 4) act(() => publish({ type: "host.disconnected" }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(calls.map(t => t - calls[0])).toEqual(offsets.slice(0, stop + 1));
    expect(result.current.bootError).toContain(stop < 4 ? "已断开" : "5 次");
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

it("reconnects with a fresh host snapshot and keeps the unsent draft", async () => {
  let publish!: (event: DesktopPushEvent) => void;
  let bootCount = 0;
  const rpc = vi.fn(async (method: string) => method === "app.bootstrap"
    ? {
      sessions: [],
      activeSession: { sessionId: "session", runStatus: ++bootCount === 1 ? "running" : "paused", messages: [] },
      pendingApprovals: [],
    }
    : { branch: null });
  const client = {
    rpc, setThemeOverlay: async () => {},
    onEvent(listener: typeof publish) { publish = listener; return () => {}; },
    onComposeText: () => () => {},
  } as unknown as DesktopBridgeClient;
  const { result } = renderHook(() => useDesktopWorkbench(client));
  await waitFor(() => expect(result.current.activeSession?.runStatus).toBe("running"));
  act(() => {
    result.current.setComposerDraft("本地草稿");
    publish({ type: "host.disconnected" });
  });
  expect(result.current.bootError).toContain("已断开");
  expect(await result.current.sendMessage("本地草稿")).toBe(false);
  await act(() => result.current.bootstrap());
  expect(result.current.bootError).toBeNull();
  expect(result.current.activeSession?.runStatus).toBe("paused");
  expect(result.current.composerDraft).toBe("本地草稿");
  expect(rpc.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
});

it("repairs a missed delta from a Host snapshot and replays later deltas exactly once", async () => {
  let publish!: (event: DesktopEventFrame) => void;
  const cursor = (sequence: number) => ({ schemaVersion: 1 as const, hostId: "host", sequence });
  const snapshot = (sequence: number, content: string) => ({
    cursor: cursor(sequence),
    sessions: [],
    activeSession: {
      sessionId: "s", activeRunId: "running", runStatus: "running",
      messages: [{ id: "a", role: "assistant", content }], timeline: [],
    },
    pendingApprovals: [],
  });
  let resolveSnapshot!: (value: ReturnType<typeof snapshot>) => void;
  const reloaded = new Promise((resolve) => { resolveSnapshot = resolve; });
  let count = 0;
  const rpc = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === "app.bootstrap") return ++count === 1 ? snapshot(2, "A") : reloaded;
    return { branch: null };
  });
  const client = {
    rpc, setThemeOverlay: async () => {},
    onEvent(listener: typeof publish) { publish = listener; return () => {}; },
    onComposeText: () => () => {},
  } as unknown as DesktopBridgeClient;
  const { result } = renderHook(() => useDesktopWorkbench(client));
  await waitFor(() => expect(result.current.activeSession?.messages[0].content).toBe("A"));
  const delta = (sequence: number, text: string): DesktopEventFrame => ({
    type: "chat.delta", sessionId: "s", runId: "running", assistantMessageId: "a",
    delta: text, timestamp: sequence, cursor: cursor(sequence),
  });
  act(() => {
    publish(delta(3, "B"));
    publish(delta(3, "B"));
    publish(delta(5, "D"));
    publish(delta(6, "E"));
    publish(delta(6, "E"));
  });
  expect(result.current.activeSession?.messages[0].content).toBe("AB");
  expect(result.current.loading).toBe(true);
  expect(rpc).toHaveBeenCalledWith("app.bootstrap", { sessionId: "s" });
  await act(async () => { resolveSnapshot(snapshot(5, "ABCD")); });
  expect(result.current.activeSession?.messages[0].content).toBe("ABCDE");
  const select = result.current.selectSession;
  for (let i = 7; i <= 30; i++) act(() => publish(delta(i, "字")));
  expect(result.current.activeSession?.messages[0].content).toBe("ABCDE");
  await waitFor(() => expect(result.current.activeSession?.messages[0].content).toBe("ABCDE" + "字".repeat(24)));
  expect(result.current.selectSession).toBe(select);
  expect(result.current.loading).toBe(false);
  expect(count).toBe(2);
  expect(rpc.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
});

it("switches back to chat view when opening or toggling the sidebar browser or document from another view", async () => {
  const { result } = workbenchFixture();
  await waitFor(() => expect(result.current.loading).toBe(false));

  act(() => result.current.setActiveView("files"));
  expect(result.current.activeView).toBe("files");

  act(() => result.current.openBrowserInSidebar("https://example.com"));
  expect(result.current.activeView).toBe("chat");
  expect(result.current.inspectorOpen).toBe(true);
  expect(result.current.inspectorTab).toBe("browser");

  act(() => result.current.setActiveView("settings"));
  act(() => result.current.toggleBrowserInSidebar());
  expect(result.current.activeView).toBe("chat");
  expect(result.current.inspectorOpen).toBe(true);
  expect(result.current.inspectorTab).toBe("browser");

  act(() => result.current.toggleBrowserInSidebar());
  expect(result.current.inspectorOpen).toBe(false);

  act(() => result.current.setActiveView("files"));
  act(() => result.current.openDocumentInSidebar("README.md"));
  expect(result.current.activeView).toBe("chat");
  expect(result.current.inspectorOpen).toBe(true);
  expect(result.current.inspectorTab).toBe("document");
});
