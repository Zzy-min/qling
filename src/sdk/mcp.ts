// Pure-TS MCP registry, store, and preset subpath export (zero native ABI).
export {
  MCPRegistry,
  spillMcpResult,
  sanitizeMcpDumpStem,
  type McpDumpKind,
  type McpSpillOptions,
} from "../mcp/registry.js";

export {
  loadMcpStore,
  saveMcpStore,
  addMcpPresetToStore,
  addCustomMcpToStore,
  removeMcpFromStore,
  mergeMcpServers,
  defaultMcpStorePath,
  type StoredMcpServer,
  type McpStoreFile,
} from "../mcp/store.js";

export {
  getMcpPreset,
  listMcpPresets,
  type McpPreset,
} from "../mcp/presets.js";

export type {
  MCPServerConfig,
  MCPToolAnnotations,
  MCPToolDefinition,
  MCPConnectResult,
  MCPToolCallResult,
  MCPMessage,
  MCPMCPConfig,
} from "../mcp/types.js";
