import { MCPClient } from "../mcp/client.js";
import type { MCPServerConfig } from "../mcp/types.js";
import type { DesktopMcpProbeResult } from "./protocol.js";

const DEFAULT_PROBE_TIMEOUT_MS = 6000;

/**
 * Connect to one MCP server, list its tools, then tear the connection down again.
 *
 * The probe is bounded and never throws: the settings page needs to show *why* a server is broken,
 * and a spawned stdio process must not survive the request.
 */
export async function probeMcpServer(
  config: MCPServerConfig,
  options: { timeoutMs?: number } = {}
): Promise<DesktopMcpProbeResult> {
  const timeoutMs = Math.min(15_000, Math.max(1_000, Number(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS) || DEFAULT_PROBE_TIMEOUT_MS));
  const base = { name: config.name, latencyMs: 0, toolCount: 0, tools: [] as DesktopMcpProbeResult["tools"] };

  if (config.enabled === false) {
    return { ...base, status: "disabled" };
  }

  const started = Date.now();
  const client = new MCPClient(
    { ...config, name: config.name },
    { connection: timeoutMs, call: timeoutMs, logStderr: false }
  );
  try {
    const result = await client.connect();
    const latencyMs = Date.now() - started;
    if (result.status !== "connected") {
      return {
        ...base,
        status: "failed",
        latencyMs,
        error: result.error || "MCP 握手失败（未返回错误详情）",
      };
    }
    const tools = result.tools
      .map((tool) => ({ name: tool.name, description: tool.description ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { name: config.name, status: "connected", latencyMs, toolCount: tools.length, tools };
  } catch (err) {
    return {
      ...base,
      status: "failed",
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}
