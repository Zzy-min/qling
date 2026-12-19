import type { Channel } from "../channels/types.js";
import type { ApprovalGate } from "../guard/approval.js";
import type { MemoryStore } from "../memory.js";
import { createMcpInnerCallGate } from "../mcp/inner-call-gate.js";
import type { MCPRegistry } from "../mcp/registry.js";
import type { ToolPipeline } from "../pipeline/hooks.js";
import type { LlmHttpClient } from "../providers/llm-client.js";
import { RuntimeServices } from "../runtime-services.js";
import type { AgentConfig } from "../types.js";

export interface AgentRuntimeServicesFactoryInput {
  config: AgentConfig;
  llmClient: LlmHttpClient;
  memoryStore: MemoryStore;
  stateDir: string;
  pipeline: ToolPipeline;
  approvalGate: ApprovalGate;
  channel: () => Pick<Channel, "requestApproval"> | null;
  sessionId: () => string | undefined;
  registry: () => Pick<MCPRegistry, "callTool" | "getCatalogTool"> | null;
  signal: () => AbortSignal | undefined;
}

/** Assemble agent-owned dispatch services and their inner-MCP authorization gate. */
export function createAgentRuntimeServices(
  input: AgentRuntimeServicesFactoryInput,
): RuntimeServices {
  const toolAllowlist = input.config.runtime?.toolAllowlist ?? null;
  const mcpInnerCallGate = createMcpInnerCallGate({
    pipeline: input.pipeline,
    approvalGate: input.approvalGate,
    channel: input.channel,
    sessionId: input.sessionId,
    registry: input.registry,
    isToolAllowed: (fullName) => !toolAllowlist?.length || toolAllowlist.includes(fullName),
  });
  return new RuntimeServices(
    input.llmClient,
    input.memoryStore,
    {
      provider: input.config.provider ?? "unknown",
      model: input.config.model,
      workspaceDir: input.config.runtime?.workspaceDir ?? null,
      stateDir: input.stateDir,
      fileCacheDir: input.config.runtime?.fileCacheDir ?? input.stateDir,
      toolAllowlist,
    },
    {
      signal: input.signal,
      mcpInnerCallGate,
    },
  );
}
