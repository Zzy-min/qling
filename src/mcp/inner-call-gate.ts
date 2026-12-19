import type { Channel } from "../channels/types.js";
import { ApprovalGate, ApprovalRequiredError } from "../guard/approval.js";
import { fingerprintToolArguments } from "../guard/approval-fingerprint.js";
import { getPermissionGrantStore } from "../guard/permission-grants.js";
import type { ToolPipeline } from "../pipeline/hooks.js";
import { toolError } from "../utils/tool-errors.js";
import type { ToolResult } from "../types.js";
import { mcpToolsToNativeDefinitions, mcpToolFullName } from "./bridge.js";
import type { MCPRegistry } from "./registry.js";

export type McpToolCaller = (
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ToolResult>;

export type McpInnerCallGate = (
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  outerCallId: string,
) => Promise<ToolResult>;

export interface McpInnerCallGateDeps {
  pipeline: ToolPipeline;
  approvalGate: ApprovalGate;
  channel: () => Pick<Channel, "requestApproval"> | null;
  sessionId: () => string | undefined;
  registry: () => Pick<MCPRegistry, "callTool" | "getCatalogTool"> | null;
  /** Session tool allowlist, checked against the resolved inner tool name. */
  isToolAllowed?: (fullName: string) => boolean;
}

function permissionError(callId: string, code: string, message: string): ToolResult {
  return {
    ...toolError(code, message, { category: "permission" }),
    tool_call_id: callId,
  };
}

/**
 * Authorize an inner MCP call as the real mcp__server__tool, then execute it
 * through a terminal registry runner. The runner never re-enters dispatchTool,
 * so approval re-entry cannot recurse into use_tool/mcp_code_exec.
 */
export function createMcpInnerCallGate(deps: McpInnerCallGateDeps): McpInnerCallGate {
  let sequence = 0;
  return async (serverName, toolName, args, signal, outerCallId) => {
    const fullName = mcpToolFullName(serverName, toolName);
    const innerId = `${outerCallId}#mcp${++sequence}`;
    if (deps.isToolAllowed && !deps.isToolAllowed(fullName)) {
      return permissionError(innerId, "TOOL_NOT_ALLOWED", `tool '${fullName}' is not allowed in this session`);
    }
    const registry = deps.registry();
    if (!registry) {
      return permissionError(innerId, "MCP_CATALOG_UNAVAILABLE", "MCP registry is not initialized");
    }

    // Search-exposure mode does not put inner definitions in config.tools.
    // Hydrate the definition so Plan Mode sees the server's readOnlyHint.
    const catalogTool = registry.getCatalogTool(fullName);
    if (catalogTool && !deps.pipeline.getToolDefs().some((tool) => tool.name === fullName)) {
      deps.pipeline.setToolDefs([
        ...deps.pipeline.getToolDefs(),
        ...mcpToolsToNativeDefinitions([catalogTool]),
      ]);
    }

    const innerCall = { id: innerId, name: fullName, arguments: args };
    const run = (approved?: { approvedToolCallId: string; approvedArgsHash: string }) =>
      deps.pipeline.execute(
        innerCall,
        () => registry.callTool(serverName, toolName, args, signal),
        { ...approved, signal },
      );

    try {
      const result = await run();
      return { ...result, tool_call_id: innerId };
    } catch (error) {
      if (!(error instanceof ApprovalRequiredError)) throw error;
      const channel = deps.channel();
      if (!channel) {
        return permissionError(
          innerId,
          "APPROVAL_CHANNEL_MISSING",
          `approval required for ${fullName}: ${error.reasons.join("; ")}`,
        );
      }
      const response = await deps.approvalGate.requestApproval({
        id: innerId,
        toolName: fullName,
        arguments: args,
        reason: error.reasons.join("; "),
        timestamp: Date.now(),
      }, channel);
      if (response.decision !== "allow" || response.requestId !== innerId) {
        return permissionError(innerId, "APPROVAL_DENIED", `user denied ${fullName}`);
      }

      try {
        const result = await run({
          approvedToolCallId: innerId,
          approvedArgsHash: fingerprintToolArguments(args),
        });
        if (!result.is_error) {
          try {
            getPermissionGrantStore().remember(fullName, {
              reason: "user approval",
              sessionId: deps.sessionId(),
              arguments: args,
            });
          } catch {
            // Grant persistence must not turn a successful approved call into a failure.
          }
        }
        return { ...result, tool_call_id: innerId };
      } catch (reentryError) {
        if (reentryError instanceof ApprovalRequiredError) {
          return permissionError(
            innerId,
            "APPROVAL_REENTRY_BLOCKED",
            reentryError.reasons.join("; "),
          );
        }
        throw reentryError;
      }
    }
  };
}
