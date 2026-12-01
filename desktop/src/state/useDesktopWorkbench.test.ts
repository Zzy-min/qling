import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopEventFrame, DesktopPushEvent, DesktopSessionDetail } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { useDesktopWorkbench } from "./useDesktopWorkbench";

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
  expect(result.current.loading).toBe(false);
  expect(count).toBe(2);
  expect(rpc.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
});
