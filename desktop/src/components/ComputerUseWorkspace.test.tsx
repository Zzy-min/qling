import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DesktopComputerUseStatus } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { ComputerUseWorkspace } from "./ComputerUseWorkspace";

afterEach(cleanup);

const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function makeMockClient(initialState: DesktopComputerUseStatus) {
  let state = initialState;
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "computerUse.status") return state;
    if (method === "computerUse.listWindows") {
      return {
        windows: [{ pid: 4242, windowId: 1001, title: "Notepad Demo", width: 800, height: 600 }],
        state,
      };
    }
    if (method === "computerUse.capture") {
      state = {
        ...state,
        mode: "observing",
        target: { pid: 4242, windowId: 1001, title: "Notepad Demo", width: 800, height: 600 },
        latestFrame: {
          snapshotId: "snap-1",
          pid: 4242,
          windowId: 1001,
          windowTitle: "Notepad Demo",
          width: 800,
          height: 600,
          capturedAt: Date.now(),
          frameHash: "abcdef1234567890",
          dataUrl: SAMPLE_PNG,
          elementCount: 3,
        },
      };
      return { frame: state.latestFrame, state };
    }
    if (method === "computerUse.takeover") {
      state = {
        ...state,
        mode: "takeover",
        streaming: false,
        inputStoppedConfirmed: true,
      };
      return state;
    }
    return state;
  });

  return {
    rpc,
    onEvent: () => () => {},
    onComposeText: () => () => {},
    pickDirectory: async () => null,
    pickFiles: async () => [],
    saveFile: async () => ({ saved: false }),
    revealInFolder: async () => ({ ok: true }),
    openExternal: async () => ({ ok: true }),
    setThemeOverlay: async (theme: "dark" | "light") => ({ ok: true, theme }),
    newWindow: async () => ({ ok: true }),
    openQuickAsk: async () => ({ ok: true }),
    sendQuickAskPrompt: async () => ({ ok: true }),
    closeQuickAsk: async () => ({ ok: true }),
    getDesktopMeta: async () => ({
      appVersion: "1.5.0",
      electronVersion: "40.9.3",
      chromeVersion: "136",
      platform: "win32",
      arch: "x64",
      isWindows11Overlay: true,
    }),
  } as unknown as DesktopBridgeClient & { rpc: ReturnType<typeof vi.fn> };
}

describe("ComputerUseWorkspace", () => {
  it("lists real windows, captures frame with metadata, and confirms human takeover via Runtime RPC", async () => {
    const initial: DesktopComputerUseStatus = {
      driverAvailable: true,
      driverPath: "C:\\mock\\cua-driver.exe",
      mode: "idle",
      streaming: false,
      intervalMs: 1200,
      target: null,
      latestFrame: null,
      lastAction: null,
      lastError: null,
      inputStoppedConfirmed: false,
      updatedAt: Date.now(),
    };

    const client = makeMockClient(initial);
    const Harness: React.FC = () => {
      const [liveState, setLiveState] = React.useState<DesktopComputerUseStatus | null>(initial);
      return (
        <ComputerUseWorkspace
          client={client}
          activeSessionId="sess-1"
          liveState={liveState}
          onStateUpdated={setLiveState}
          onToast={vi.fn()}
        />
      );
    };

    render(<Harness />);

    fireEvent.click(screen.getByTestId("cua-list-windows-btn"));
    await waitFor(() => expect(screen.getByTestId("cua-window-1001")).toBeTruthy());

    fireEvent.click(screen.getByTestId("cua-window-1001"));
    await waitFor(() => expect(screen.getByTestId("cua-frame-img")).toBeTruthy());
    const stageText = screen.getByTestId("cua-frame-stage").textContent ?? "";
    expect(stageText).toContain("800×600");
    expect(stageText).toContain("#abcdef12");

    fireEvent.click(screen.getByTestId("cua-takeover-btn"));
    await waitFor(() => expect(screen.getByTestId("cua-takeover-confirmed")).toBeTruthy());
    expect(client.rpc).toHaveBeenCalledWith("computerUse.takeover", { sessionId: "sess-1" });
  });

  it("renders honest driver unavailable notice without faking frames", async () => {
    const unavailable: DesktopComputerUseStatus = {
      driverAvailable: false,
      driverPath: null,
      mode: "idle",
      streaming: false,
      intervalMs: 1200,
      target: null,
      latestFrame: null,
      lastAction: null,
      lastError: "未检测到本地 Computer Use 驱动",
      inputStoppedConfirmed: false,
      updatedAt: Date.now(),
    };
    const client = makeMockClient(unavailable);
    render(
      <ComputerUseWorkspace
        client={client}
        activeSessionId="sess-1"
        liveState={unavailable}
        onStateUpdated={vi.fn()}
        onToast={vi.fn()}
      />
    );
    expect(screen.getByTestId("cua-driver-unavailable")).toBeTruthy();
    expect(screen.queryByTestId("cua-frame-img")).toBeNull();
  });
});
