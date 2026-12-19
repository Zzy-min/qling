
// ============================================================
// 轻灵 - 工具调度器
// ============================================================

import { ToolCall, ToolResult, ToolDefinition } from "../types.js";
import * as manifest from "./manifest.js";
import { toolError } from "./error-utils.js";
import { isMCPTool, parseMCPToolName } from "../mcp/bridge.js";
import type { MCPRegistry } from "../mcp/registry.js";
import type { McpInnerCallGate } from "../mcp/inner-call-gate.js";
import { ToolCapabilityRegistry } from "../harness/tool-capability.js";
import { computerUseTool } from "../computer-use/schema.js";
import type { ComputerUseController } from "../computer-use/controller.js";
import type { ComputerUseTelemetrySink } from "../computer-use/telemetry.js";
import { getRuntimeExecutionIdentity, getRuntimeRootsFromEnv } from "../runtime-paths.js";
import { KillSwitchController } from "../guard/kill-switch.js";

export const toolSearchTool: ToolDefinition = {
  name: "tool_search",
  description: "Search the local capability catalog with BM25 and return relevant tool names and usage schemas.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number" },
    },
    required: ["query"],
  },
  readOnly: true,
  destructive: false,
  concurrencySafe: true,
  scenes: ["discovery"],
  effortHint: "low",
};

export * from "./manifest.js";
export { computerUseTool };

type ToolHandler = (
  args: Record<string, unknown>,
  context?: { signal?: AbortSignal; callId?: string }
) => Promise<ToolResult>;

function lazy(load: () => Promise<unknown>): ToolHandler {
  let handler: ToolHandler | undefined;
  return async (args, context) => {
    context?.signal?.throwIfAborted();
    handler ??= await load() as ToolHandler;
    context?.signal?.throwIfAborted();
    return handler(args, context);
  };
}

const builtins: [ToolDefinition, ToolHandler][] = [
  [manifest.bashTool, lazy(async () => (await import("./bash.js")).runBash)],
  [manifest.readTool, lazy(async () => (await import("./read.js")).runRead)],
  [manifest.writeTool, lazy(async () => (await import("./write.js")).runWrite)],
  [manifest.todoTool, lazy(async () => (await import("./todo.js")).runTodo)],
  [manifest.skillTool, lazy(async () => (await import("./skill.js")).runSkill)],
  [manifest.skillManageTool, lazy(async () => (await import("./skill-manage.js")).runSkillManage)],
  [manifest.searchTool, lazy(async () => (await import("./search.js")).runSearch)],
  [manifest.plannerTool, lazy(async () => (await import("./planner.js")).runPlanner)],
  [manifest.urlFetchTool, lazy(async () => (await import("./url-fetch.js")).runUrlFetch)],
  [manifest.deepseekSearchTool, lazy(async () => (await import("./deepseek-web.js")).runDeepseekSearch)],
  [manifest.deepseekFetchTool, lazy(async () => (await import("./deepseek-web.js")).runDeepseekFetch)],
  [manifest.webSearchTool, lazy(async () => (await import("./deepseek-web.js")).runDeepseekSearch)],
  [manifest.webFetchTool, lazy(async () => (await import("./deepseek-web.js")).runDeepseekFetch)],
  [manifest.subtaskTool, lazy(async () => (await import("./subtask.js")).runSubtask)],
  [manifest.visionAnalyzeTool, lazy(async () => (await import("./vision-analyze.js")).runVisionAnalyze)],
  [manifest.browserFetchTool, lazy(async () => (await import("./browser-fetch.js")).runBrowserFetch)],
  [manifest.browserActTool, lazy(async () => (await import("./browser-act.js")).runBrowserAct)],
  [manifest.codeSymbolsTool, lazy(async () => (await import("./code-symbols.js")).runCodeSymbols)],
  [manifest.lspTool, lazy(async () => (await import("./lsp.js")).runLsp)],
  [manifest.patchTool, lazy(async () => (await import("./patch.js")).runPatch)],
  [manifest.bgListTool, lazy(async () => (await import("./bg-task.js")).runBgList)],
  [manifest.bgWaitTool, lazy(async () => (await import("./bg-task.js")).runBgWait)],
  [manifest.bgKillTool, lazy(async () => (await import("./bg-task.js")).runBgKill)],
  [manifest.bgReconcileTool, lazy(async () => (await import("./bg-task.js")).runBgReconcile)],
  [manifest.repoMapTool, lazy(async () => (await import("./repo-intelligence.js")).runRepoMap)],
  [manifest.repoQueryTool, lazy(async () => (await import("./repo-intelligence.js")).runRepoQuery)],
  [manifest.impactAnalysisTool, lazy(async () => (await import("./repo-intelligence.js")).runImpactAnalysis)],
  [manifest.verifyTool, lazy(async () => (await import("./verify.js")).runVerify)],
];

export const ALL_TOOLS: ToolDefinition[] = [computerUseTool, ...builtins.map(([tool]) => tool), toolSearchTool];
const handlers = new Map(builtins.map(([tool, run]) => [tool.name, run]));
handlers.set(manifest.readAnchoredTool.name, lazy(async () => (await import("./anchored-edit.js")).runReadAnchored));
handlers.set(manifest.patchAnchoredTool.name, lazy(async () => (await import("./anchored-edit.js")).runPatchAnchored));

export interface ToolRegistryBuildOptions {
  staticEnabled?: Record<string, boolean>;
  allowedNames?: ReadonlySet<string>;
  runtimeInjected?: ToolDefinition[];
  channelContextual?: ToolDefinition[];
}

export function buildToolRegistry(options: ToolRegistryBuildOptions = {}): ToolDefinition[] {
  const staticEnabled = options.staticEnabled ?? {};
  const allowedNames = options.allowedNames;
  const isAllowed = (name: string) => !allowedNames || allowedNames.has(name);
  const staticLayer = ALL_TOOLS.filter((t) => staticEnabled[t.name] !== false && isAllowed(t.name) &&
    (t.name !== "computer_use" || /^(1|true|yes|on)$/i.test(process.env.QLING_FEATURES_COMPUTER_USE ?? "")));
  const merged = [...staticLayer, ...(options.runtimeInjected ?? []), ...(options.channelContextual ?? [])];

  const byName = new Map<string, ToolDefinition>();
  for (const tool of merged) {
    if (isAllowed(tool.name)) byName.set(tool.name, tool);
  }
  return Array.from(byName.values());
}


export type ToolDispatcher = ((toolCall: ToolCall, signal?: AbortSignal) => Promise<ToolResult>) & {
  close?: () => Promise<void>;
};

export interface ToolDispatcherOptions {
  mcpRegistry?: MCPRegistry | null | (() => MCPRegistry | null);
  mcpInnerCallGate?: McpInnerCallGate;
  allowedNames?: ReadonlySet<string>;
  computerUse?: Pick<ComputerUseController, "execute" | "close">;
  computerUseConfig?: { enabled: boolean; driverPath: string; stateDir: string };
  computerUseTelemetry?: ComputerUseTelemetrySink;
  signal?: () => AbortSignal | undefined;
}


export function createToolDispatcher(options: ToolDispatcherOptions = {}): ToolDispatcher {
  const config = options.computerUseConfig ?? {
    enabled: /^(1|true|yes|on)$/i.test(process.env.QLING_FEATURES_COMPUTER_USE ?? ""),
    driverPath: process.env.QLING_COMPUTER_USE_DRIVER_PATH,
    stateDir: getRuntimeRootsFromEnv().fileStateDir,
  };
  let closed = false;
  let computerUse = options.computerUse ? Promise.resolve(options.computerUse) : undefined;
  async function loadComputerUse() {
    const [{ ComputerUseController }, { CuaMcpDriver, resolveDefaultCuaDriverPath }] = await Promise.all([
      import("../computer-use/controller.js"), import("../computer-use/driver.js"),
    ]);
    const command = config.driverPath ?? (config.enabled ? resolveDefaultCuaDriverPath() : null) ?? "";
    return new ComputerUseController({
      enabled: config.enabled, stateDir: config.stateDir,
      driver: new CuaMcpDriver({ command }),
      telemetry: options.computerUseTelemetry,
      identity: () => { const owner = getRuntimeExecutionIdentity(); return `${owner.sessionId ?? "local"}:${owner.runId ?? "local"}`; },
    });
  }
  const resolveRegistry = () => typeof options.mcpRegistry === "function"
    ? options.mcpRegistry()
    : options.mcpRegistry ?? null;
  const dispatch: ToolDispatcher = async (toolCall, callSignal) => {
    const { id, name } = toolCall;
    if (options.allowedNames && !options.allowedNames.has(name)) {
      return { ...toolError("TOOL_NOT_ALLOWED", `tool '${name}' is not allowed in this session`,
        { category: "permission" }), tool_call_id: id };
    }
    const parent = options.signal?.();
    const signal = callSignal && parent && callSignal !== parent
      ? AbortSignal.any([callSignal, parent]) : callSignal ?? parent;
    try {
      signal?.throwIfAborted();
      return { ...await invoke(toolCall, signal), tool_call_id: id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const canceled = signal?.aborted || /aborted|cancell?ed/i.test(message);
      return { ...toolError(canceled ? "TOOL_CANCELED" : "TOOL_DISPATCH_FAILED",
        canceled ? "Tool execution canceled" : message, { category: "runtime" }), tool_call_id: id };
    }
  };

  async function invoke(toolCall: ToolCall, effectiveSignal?: AbortSignal): Promise<ToolResult> {
    if (toolCall.name === "computer_use") {
      const controller = closed ? undefined : await (computerUse ??= loadComputerUse().catch(error => {
        computerUse = undefined;
        throw error;
      })).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ERR_MODULE_NOT_FOUND" && error.message.includes("@qlingzzy/qling-computer-use")) return null;
        throw error;
      });
      if (controller === null) {
        return { ...toolError("TOOL_UNAVAILABLE", "Install @qlingzzy/qling-computer-use matching the core version",
          { retriable: false, category: "runtime" }), tool_call_id: toolCall.id };
      }
      if (!controller || closed) {
        return {
          tool_call_id: toolCall.id,
          is_error: true,
          output: JSON.stringify({ ok: false, verdict: "blocked", code: "COMPUTER_USE_CLOSED" }),
        };
      }
      effectiveSignal?.throwIfAborted();
      return controller.execute(toolCall.arguments, effectiveSignal);
    }
    const registry = resolveRegistry();
    // MCP tool routing is bound to this dispatcher instance.
    if (isMCPTool(toolCall.name) && registry) {
      const parsed = parseMCPToolName(toolCall.name);
      if (parsed) return registry.callTool(parsed.serverName, parsed.toolName, toolCall.arguments, effectiveSignal);
    }
    if (toolCall.name === "tool_search") {
      const query = String(toolCall.arguments.query ?? "").trim();
      if (!query) return { ...toolError("TOOL_SEARCH_INVALID", "query is required"), tool_call_id: toolCall.id };
      const limit = Math.max(1, Math.min(20, Number(toolCall.arguments.limit ?? 8)));
      const matches = new ToolCapabilityRegistry(buildToolRegistry()).search(query, limit);
      return {
        tool_call_id: toolCall.id,
        output: matches.map((tool) => `${tool.name}: ${tool.description}\nschema: ${JSON.stringify(tool.parameters)}`).join("\n\n") || "(no matching tools)",
        is_error: false,
      };
    }

    if (toolCall.name === "search_tool" || toolCall.name === "use_tool") {
      const catalog = await import("./mcp-catalog.js");
      effectiveSignal?.throwIfAborted();
      if (toolCall.name === "search_tool") {
        return catalog.runSearchToolCatalog(toolCall.arguments, registry);
      }
      const gate = options.mcpInnerCallGate;
      return catalog.runUseCatalogTool(
        toolCall.arguments,
        registry,
        effectiveSignal,
        gate
          ? (serverName, toolName, args, signal) =>
              gate(serverName, toolName, args, signal, toolCall.id)
          : undefined,
      );
    }
    if (toolCall.name === "mcp_code_exec") {
      if (!registry) {
        return {
          ...toolError("MCP_CATALOG_UNAVAILABLE", "MCP registry is not initialized"),
          tool_call_id: toolCall.id,
        };
      }
      const code = String(toolCall.arguments.code ?? "");
      const allowedTools = Array.isArray(toolCall.arguments.allowed_tools)
        ? toolCall.arguments.allowed_tools.map(String)
        : undefined;
      const roots = getRuntimeRootsFromEnv();
      const killSwitch = new KillSwitchController({ stateDir: roots.fileStateDir });
      const { executeMcpProgram } = await import("../mcp/code-execution-bridge.js");
      const execRes = await executeMcpProgram(code, {
        signal: effectiveSignal,
        registry,
        callTool: options.mcpInnerCallGate
          ? (serverName, toolName, args, signal) =>
              options.mcpInnerCallGate!(serverName, toolName, args, signal, toolCall.id)
          : undefined,
        allowedTools,
        maxCalls: Number(toolCall.arguments.max_calls ?? 16),
        timeoutMs: Number(toolCall.arguments.timeout_ms ?? 5000),
        killSwitch,
      });
      if (execRes.error === "TOOL_CANCELED") effectiveSignal?.throwIfAborted();
      return {
        tool_call_id: toolCall.id,
        output: JSON.stringify(execRes, null, 2),
        is_error: !execRes.ok,
      };
    }

    const handler = handlers.get(toolCall.name);
    if (!handler) {
      return { ...toolError("TOOL_NOT_FOUND", `unknown tool '${toolCall.name}'`), tool_call_id: toolCall.id };
    }
    // Root selection is host-owned; never accept replacement roots from model arguments.
    const { workspaceDir: _workspace, __qling_workspace_dir: _internalWorkspace, ...args } = toolCall.arguments;
    return handler(args, { signal: effectiveSignal, callId: toolCall.id });
  }
  dispatch.close = async () => {
    closed = true;
    if (computerUse) await (await computerUse).close();
  };
  return dispatch;
}

const defaultDispatcher = createToolDispatcher();

export async function dispatch(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
  return defaultDispatcher(toolCall, signal);
}
