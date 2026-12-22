import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { DocumentPreviewCanvas } from "./DocumentPreviewCanvas";
import { SettingsCenter } from "./SettingsCenter";
import { FilesWorkspace } from "./FilesWorkspace";
import { mergeComputerUseState } from "../state/useDesktopWorkbench";

function createMockClient(overrides: Partial<DesktopBridgeClient> = {}): DesktopBridgeClient {
  return {
    rpc: vi.fn(async () => ({})),
    onEvent: vi.fn(() => () => {}),
    onDeepLink: vi.fn(() => () => {}),
    onCompose: vi.fn(() => () => {}),
    onOpenBrowserTab: vi.fn(() => () => {}),
    openExternal: vi.fn(async () => {}),
    pickDirectory: vi.fn(async () => null),
    pickFiles: vi.fn(async () => []),
    saveFile: vi.fn(async () => ({ saved: false })),
    windowAction: vi.fn(async () => {}),
    platform: "win32",
    ...overrides,
  } as DesktopBridgeClient;
}

describe("Wave 3 Cohesion & P10 Preview Invariants", () => {
  it("P10: does not flag truncated JSON as invalid syntax", () => {
    render(
      <DocumentPreviewCanvas
        doc={{
          relativePath: "large.json",
          fullPath: "/tmp/large.json",
          fileName: "large.json",
          extension: ".json",
          format: "json",
          size: 500_000,
          truncated: true,
          content: '{"items": [1, 2, 3',
        }}
      />
    );
    expect(screen.queryByText(/JSON 语法异常/)).toBeNull();
  });

  it("P10: paginates large XLSX sheets at 200 rows with load-more button", () => {
    const rows = [["id", "name"], ...Array.from({ length: 350 }, (_, i) => [String(i + 1), `Row ${i + 1}`])];
    render(
      <DocumentPreviewCanvas
        doc={{
          relativePath: "sheet.xlsx",
          fullPath: "/tmp/sheet.xlsx",
          fileName: "sheet.xlsx",
          extension: ".xlsx",
          format: "xlsx",
          size: 10_000,
          sheets: [{ name: "Sheet1", rows, totalRows: 351, totalCols: 2, truncated: false }],
        }}
      />
    );
    const loadMore = screen.getByTestId("xlsx-load-more");
    expect(loadMore.textContent).toContain("200 / 350");
    fireEvent.click(loadMore);
    expect(screen.queryByTestId("xlsx-load-more")).toBeNull();
  });

  it("SettingsCenter: passes provider in settings.testConnection and syncs initialSection", async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === "settings.testConnection") return { ok: true, message: "OK" };
      if (method === "mcp.list") return { servers: [] };
      if (method === "mcp.presets") return { presets: [] };
      return {};
    });
    const client = createMockClient({ rpc: rpc as DesktopBridgeClient["rpc"] });
    const onToast = vi.fn();
    const { rerender } = render(
      <SettingsCenter
        client={client}
        settings={{
          provider: "openai",
          model: "gpt-4o",
          endpoint: "https://api.openai.com/v1",
          hasApiKey: true,
          presets: [],
        } as any}
        theme="dark"
        fontScale="md"
        density="comfortable"
        initialSection="approvals"
        approvalsSlot={<div>Approvals Slot</div>}
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={onToast}
      />
    );
    expect(screen.getByText("Approvals Slot")).toBeTruthy();

    rerender(
      <SettingsCenter
        client={client}
        settings={{
          provider: "openai",
          model: "gpt-4o",
          endpoint: "https://api.openai.com/v1",
          hasApiKey: true,
          presets: [],
        } as any}
        theme="dark"
        fontScale="md"
        density="comfortable"
        initialSection="models"
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={onToast}
      />
    );

    const testBtn = await screen.findByRole("button", { name: /测试端点连通性|Test Connection/i });
    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        "settings.testConnection",
        expect.objectContaining({ provider: "openai", endpoint: "https://api.openai.com/v1" }),
      );
    });
  });

  it("FilesWorkspace: ignores stale out-of-order openFile responses", async () => {
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    const rpc = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.tree") {
        return Promise.resolve({
          entries: [
            { name: "first.txt", relativePath: "first.txt", kind: "file" },
            { name: "second.txt", relativePath: "second.txt", kind: "file" },
          ],
        });
      }
      if (method === "workspace.artifacts") return Promise.resolve({ artifacts: [] });
      if (method === "document.preview" && params?.path === "first.txt") {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      if (method === "document.preview" && params?.path === "second.txt") {
        return new Promise((resolve) => { resolveSecond = resolve; });
      }
      return Promise.resolve({});
    });
    const client = createMockClient({ rpc: rpc as DesktopBridgeClient["rpc"] });
    render(
      <FilesWorkspace
        client={client}
        workspaceDir="/repo"
        initialFilePath={null}
        gitDiff={null}
        onRefreshGitDiff={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );
    const firstBtn = await screen.findByText("first.txt");
    const secondBtn = await screen.findByText("second.txt");
    fireEvent.click(firstBtn);
    fireEvent.click(secondBtn);

    // Resolve second FIRST, then stale first
    resolveSecond({
      relativePath: "second.txt",
      fullPath: "/repo/second.txt",
      fileName: "second.txt",
      extension: ".txt",
      format: "text",
      size: 12,
      content: "SECOND CONTENT",
    });
    await screen.findByText("SECOND CONTENT");

    resolveFirst({
      relativePath: "first.txt",
      fullPath: "/repo/first.txt",
      fileName: "first.txt",
      extension: ".txt",
      format: "text",
      size: 11,
      content: "FIRST STALE",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("FIRST STALE")).toBeNull();
    expect(screen.getByText("SECOND CONTENT")).toBeTruthy();
  });

  it("P1: mergeComputerUseState preserves latestFrame.dataUrl when push omits dataUrl for same frameHash", () => {
    const prev = {
      driverAvailable: true,
      mode: "streaming" as const,
      streaming: true,
      intervalMs: 1200,
      target: null,
      latestFrame: {
        snapshotId: "s1",
        pid: 1,
        windowId: 2,
        windowTitle: "Win",
        width: 100,
        height: 80,
        capturedAt: 1,
        frameHash: "abc123",
        dataUrl: "data:image/png;base64,FULLDATA",
        elementCount: 1,
      },
      lastAction: null,
      lastError: null,
      inputStoppedConfirmed: false,
      updatedAt: 1,
    };
    const nextActionState = {
      ...prev,
      lastAction: "click",
      latestFrame: { ...prev.latestFrame, dataUrl: "" },
    };
    const merged = mergeComputerUseState(prev, nextActionState);
    expect(merged.latestFrame?.dataUrl).toBe("data:image/png;base64,FULLDATA");

    const nextFrame = { ...prev.latestFrame, frameHash: "def456", dataUrl: "data:image/png;base64,NEWFRAME" };
    const mergedNew = mergeComputerUseState(prev, nextActionState, nextFrame);
    expect(mergedNew.latestFrame?.dataUrl).toBe("data:image/png;base64,NEWFRAME");
  });
});
