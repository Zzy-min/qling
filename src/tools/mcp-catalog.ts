import type { ToolResult } from "../types.js";
import type { MCPRegistry } from "../mcp/registry.js";
import type { McpToolCaller } from "../mcp/inner-call-gate.js";
import { toolError, toolSuccess } from "./error-utils.js";

import { searchToolCatalogTool } from "./manifest.js";
export { searchToolCatalogTool };

import { useCatalogTool } from "./manifest.js";
export { useCatalogTool };

export const MCP_CATALOG_TOOLS = [searchToolCatalogTool, useCatalogTool];

export async function runSearchToolCatalog(
  args: Record<string, unknown>,
  registry: (Pick<MCPRegistry, "searchTools"> & Partial<Pick<MCPRegistry, "listDeferredToolStubs">>) | null = null
): Promise<ToolResult> {
  if (!registry) return toolError("MCP_CATALOG_UNAVAILABLE", "MCP registry is not initialized");
  const mode = args.mode === "stubs" ? "stubs" : "hydrate";
  const query = String(args.query ?? "").trim();
  if ((mode === "stubs" || query === "*") && registry.listDeferredToolStubs) {
    const stubs = registry.listDeferredToolStubs();
    return toolSuccess(JSON.stringify({ mode: "stubs", count: stubs.length, stubs }, null, 2));
  }
  if (!query) return toolError("MCP_CATALOG_INVALID_QUERY", "query is required");
  const limit = Number(args.limit ?? 5);
  const matches = registry.searchTools(query, Number.isFinite(limit) ? limit : 5);
  return toolSuccess(JSON.stringify({ query, matches }, null, 2));
}

export async function runUseCatalogTool(
  args: Record<string, unknown>,
  registry: Pick<MCPRegistry, "getCatalogTool" | "callTool"> | null = null,
  signal?: AbortSignal,
  callInner?: McpToolCaller,
): Promise<ToolResult> {
  if (!registry) return toolError("MCP_CATALOG_UNAVAILABLE", "MCP registry is not initialized");
  const name = String(args.name ?? "").trim();
  const found = registry.getCatalogTool(name);
  if (!found) {
    return toolError("MCP_CATALOG_TOOL_NOT_VISIBLE", `tool '${name}' was not found in the visible catalog`);
  }
  const toolArgs = args.arguments;
  if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
    return toolError("MCP_CATALOG_INVALID_ARGUMENTS", "arguments must be an object");
  }
  if (!callInner) {
    return toolError(
      "MCP_INNER_GATE_MISSING",
      `no host authorization gate configured for ${found.serverName}/${found.name}`,
      { category: "permission" },
    );
  }
  return callInner(found.serverName, found.name, toolArgs as Record<string, unknown>, signal);
}
