import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DesktopMemoryEntrySummary } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { SettingsCenter } from "./SettingsCenter";

afterEach(cleanup);

function createMemoryClient(initial: DesktopMemoryEntrySummary[] = []) {
  let entries = [...initial];
  let seq = 0;
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    switch (method) {
      case "memory.list":
        return { workspaceMemoryDir: "C:/state/memory/workspace/x", globalMemoryDir: "C:/state/memory/global", entries };
      case "memory.add": {
        const entry: DesktopMemoryEntrySummary = {
          id: `mem-${++seq}`,
          content: String(params?.content ?? ""),
          source: "desktop",
          importance: 0.8,
          scope: params?.scope === "global" ? "global" : "workspace",
          createdAt: Date.now(),
        };
        entries = [entry, ...entries];
        return { entry };
      }
      case "memory.update": {
        const id = String(params?.id ?? "");
        const content = String(params?.content ?? "");
        entries = entries.map((entry) => (entry.id === id ? { ...entry, content } : entry));
        return { entry: entries.find((entry) => entry.id === id) };
      }
      case "memory.delete": {
        const id = String(params?.id ?? "");
        entries = entries.filter((entry) => entry.id !== id);
        return { id, scope: "workspace" };
      }
      default:
        throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  return { client: { rpc } as unknown as DesktopBridgeClient, rpc, list: () => entries };
}

function renderSettings(client: DesktopBridgeClient, onToast = vi.fn()) {
  render(
    <SettingsCenter
      client={client}
      settings={null}
      theme="light"
      fontScale="md"
      density="comfortable"
      initialSection="memory"
      onSettingsUpdated={vi.fn()}
      onChangeTheme={vi.fn()}
      onChangeFontScale={vi.fn()}
      onChangeDensity={vi.fn()}
      onChangePermissionMode={vi.fn(async () => {})}
      onCompactContext={vi.fn(async () => {})}
      onToast={onToast}
    />
  );
  return onToast;
}

const EXISTING: DesktopMemoryEntrySummary = {
  id: "mem-old",
  content: "本项目使用 pnpm",
  source: "manual",
  importance: 0.8,
  scope: "workspace",
  createdAt: 1,
};

describe("SettingsCenter memory editing", () => {
  it("lists persisted memories loaded from memory.list", async () => {
    const { client, rpc } = createMemoryClient([EXISTING]);
    renderSettings(client);

    expect(await screen.findByTestId("memory-entry-mem-old")).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith("memory.list", { limit: 200 });
    expect(screen.getByTestId("settings-memory-section")).toBeInTheDocument();
  });

  it("adds a memory in the selected scope", async () => {
    const { client, rpc } = createMemoryClient();
    const onToast = renderSettings(client);

    await screen.findByTestId("memory-add-input");
    fireEvent.click(screen.getByTestId("memory-scope-global"));
    fireEvent.change(screen.getByTestId("memory-add-input"), { target: { value: "全局偏好：中文回复" } });
    fireEvent.click(screen.getByTestId("memory-add-btn"));

    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith("memory.add", { content: "全局偏好：中文回复", scope: "global" })
    );
    expect(await screen.findByTestId("memory-entry-mem-1")).toHaveTextContent("全局偏好：中文回复");
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("全局"));
  });

  it("edits and deletes an existing memory", async () => {
    const { client, rpc } = createMemoryClient([EXISTING]);
    renderSettings(client);

    fireEvent.click(await screen.findByTestId("memory-edit-mem-old"));
    fireEvent.change(screen.getByTestId("memory-edit-input"), { target: { value: "本项目使用 pnpm + turbo" } });
    fireEvent.click(screen.getByTestId("memory-save-btn"));

    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith("memory.update", { id: "mem-old", content: "本项目使用 pnpm + turbo" })
    );
    expect(await screen.findByText("本项目使用 pnpm + turbo")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("memory-delete-mem-old"));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("memory.delete", { id: "mem-old" }));
    await waitFor(() => expect(screen.queryByTestId("memory-entry-mem-old")).toBeNull());
  });

  it("filters the list by keyword without a round trip", async () => {
    const { client, rpc } = createMemoryClient([
      EXISTING,
      { ...EXISTING, id: "mem-two", content: "部署走 GitHub Actions" },
    ]);
    renderSettings(client);

    await screen.findByTestId("memory-entry-mem-old");
    const callsBefore = rpc.mock.calls.length;
    fireEvent.change(screen.getByTestId("memory-filter-input"), { target: { value: "actions" } });

    expect(screen.queryByTestId("memory-entry-mem-old")).toBeNull();
    expect(screen.getByTestId("memory-entry-mem-two")).toBeInTheDocument();
    expect(rpc.mock.calls.length).toBe(callsBefore);
  });
});
