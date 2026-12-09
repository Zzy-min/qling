import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DesktopMcpProbeResult, DesktopMcpServerItem } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { SettingsCenter } from "./SettingsCenter";

afterEach(cleanup);

const SERVER: DesktopMcpServerItem = {
  name: "fs-server",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem"],
  transport: "stdio",
  enabled: true,
};

const PROBE: DesktopMcpProbeResult = {
  name: "fs-server",
  status: "connected",
  latencyMs: 42,
  toolCount: 2,
  tools: [
    { name: "read_file", description: "Read a file" },
    { name: "write_file", description: "Write a file" },
  ],
};

function createClient(probeResult: DesktopMcpProbeResult = PROBE) {
  const rpc = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    switch (method) {
      case "mcp.list":
        return { servers: [SERVER] };
      case "mcp.presets":
        return { presets: [] };
      case "mcp.probe":
        return { servers: [probeResult] };
      default:
        throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  return { client: { rpc } as unknown as DesktopBridgeClient, rpc };
}

function renderSettings(client: DesktopBridgeClient, section: "mcp" | "permissions" | "diagnostics" = "mcp", locale: "zh" | "en" = "zh") {
  const onToast = vi.fn();
  render(
    <SettingsCenter
      client={client}
      settings={null}
      theme="light"
      fontScale="md"
      density="comfortable"
      initialSection={section}
      locale={locale}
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

describe("SettingsCenter MCP probe", () => {
  it("probes a single server and previews its tools", async () => {
    const { client, rpc } = createClient();
    renderSettings(client);

    fireEvent.click(await screen.findByTestId("mcp-probe-fs-server"));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("mcp.probe", { name: "fs-server" }));

    const result = await screen.findByTestId("mcp-probe-result-fs-server");
    expect(result).toHaveTextContent("42 ms");
    expect(result).toHaveTextContent("2 个工具");
    expect(screen.queryByTestId("mcp-tool-list-fs-server")).toBeNull();

    fireEvent.click(screen.getByTestId("mcp-tools-toggle-fs-server"));
    const list = await screen.findByTestId("mcp-tool-list-fs-server");
    expect(list).toHaveTextContent("read_file");
    expect(list).toHaveTextContent("Write a file");
  });

  it("surfaces the failure reason of a broken server", async () => {
    const { client } = createClient({
      name: "fs-server",
      status: "failed",
      latencyMs: 5,
      toolCount: 0,
      tools: [],
      error: "spawn npx ENOENT",
    });
    renderSettings(client);

    fireEvent.click(await screen.findByTestId("mcp-probe-fs-server"));
    const result = await screen.findByTestId("mcp-probe-result-fs-server");
    expect(result).toHaveTextContent("spawn npx ENOENT");
    expect(screen.queryByTestId("mcp-tools-toggle-fs-server")).toBeNull();
  });

  it("probes every configured server at once", async () => {
    const { client, rpc } = createClient();
    renderSettings(client);

    fireEvent.click(await screen.findByTestId("mcp-probe-all"));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("mcp.probe", {}));
    expect(await screen.findByTestId("mcp-probe-result-fs-server")).toBeInTheDocument();
  });
});

describe("SettingsCenter bilingual subsections", () => {
  it("renders the MCP, permissions and diagnostics sections in English", async () => {
    const { client } = createClient();
    renderSettings(client, "mcp", "en");
    expect(await screen.findByText(/Configured MCP servers \(1\)/)).toBeInTheDocument();
    expect(screen.getByTestId("mcp-probe-all")).toHaveTextContent("Probe all");
    cleanup();

    renderSettings(client, "permissions", "en");
    expect(await screen.findByText("Default tool approval policy")).toBeInTheDocument();
    expect(screen.getByText(/ask — ask on the desktop/)).toBeInTheDocument();
    cleanup();

    renderSettings(client, "diagnostics", "en");
    expect(await screen.findByText(/Runtime resources & health checks/)).toBeInTheDocument();
  });

  it("keeps the Chinese copy when the locale is zh", async () => {
    const { client } = createClient();
    renderSettings(client, "mcp", "zh");
    expect(await screen.findByText(/已配置的 MCP 服务器（1）/)).toBeInTheDocument();
    expect(screen.getByTestId("mcp-probe-all")).toHaveTextContent("全部连通探测");
  });
});
