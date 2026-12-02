// ============================================================
// 轻灵 - Code Execution with MCP（domain 层）
// 在受限 node:vm 沙箱中执行编程式 MCP 工具编排，将中间大结果在本地聚合后返回精简结论，
// 显著降低多步工具调用的上下文 Token 膨胀。
// ============================================================

import vm from "node:vm";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { MCPRegistry } from "./registry.js";

export interface McpCodeExecutionOptions {
  registry: Pick<MCPRegistry, "callTool">;
  allowedTools?: string[];
  timeoutMs?: number;
  maxCalls?: number;
  killSwitch?: KillSwitchController;
}

export interface McpCodeExecutionResult {
  ok: boolean;
  result?: unknown;
  callsExecuted: number;
  rawToolBytes: number;
  returnedBytes: number;
  estimatedSavedBytes: number;
  error?: string;
}

export async function executeMcpProgram(
  code: string,
  options: McpCodeExecutionOptions
): Promise<McpCodeExecutionResult> {
  if (options.killSwitch?.isActive()) {
    return {
      ok: false,
      callsExecuted: 0,
      rawToolBytes: 0,
      returnedBytes: 0,
      estimatedSavedBytes: 0,
      error: "KILL_SWITCH_ACTIVE",
    };
  }

  const maxCalls = Math.max(1, Math.min(64, Math.floor(options.maxCalls ?? 16)));
  const timeoutMs = Math.max(100, Math.min(30_000, Math.floor(options.timeoutMs ?? 3000)));
  const allowlist = options.allowedTools
    ? new Set(options.allowedTools.map((t) => t.trim()))
    : null;

  let callsExecuted = 0;
  let rawToolBytes = 0;

  const mcpProxy = Object.freeze({
    call: async (
      serverName: string,
      toolName: string,
      args: Record<string, unknown> = {}
    ): Promise<unknown> => {
      if (options.killSwitch?.isActive()) {
        throw new Error("KILL_SWITCH_ACTIVE");
      }
      if (callsExecuted >= maxCalls) {
        throw new Error(`MCP code execution call limit exceeded (${maxCalls})`);
      }
      const qualified = `${serverName}__${toolName}`;
      if (
        allowlist &&
        !allowlist.has(qualified) &&
        !allowlist.has(`mcp__${qualified}`)
      ) {
        throw new Error(`Tool not allowlisted for MCP code execution: ${qualified}`);
      }
      callsExecuted++;
      const res = await options.registry.callTool(serverName, toolName, args);
      const outputText = String(res.output ?? "");
      rawToolBytes += Buffer.byteLength(outputText, "utf8");
      if (res.is_error) {
        throw new Error(outputText || `MCP tool error: ${qualified}`);
      }
      try {
        return JSON.parse(outputText);
      } catch {
        return outputText;
      }
    },
  });

  const sandbox = vm.createContext(
    Object.freeze({
      mcp: mcpProxy,
      JSON,
      Math,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Date,
    })
  );

  try {
    const wrapped = `(async () => {\n${code}\n})()`;
    const runPromise = vm.runInContext(wrapped, sandbox, {
      timeout: timeoutMs,
      displayErrors: true,
    }) as Promise<unknown>;

    const result = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`MCP code execution timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        timer.unref?.();
      }),
    ]);

    const serialized = JSON.stringify(result ?? null) ?? "null";
    const returnedBytes = Buffer.byteLength(serialized, "utf8");
    const hostResult = serialized === "null" ? undefined : JSON.parse(serialized);
    return {
      ok: true,
      result: hostResult,
      callsExecuted,
      rawToolBytes,
      returnedBytes,
      estimatedSavedBytes: Math.max(0, rawToolBytes - returnedBytes),
    };
  } catch (err) {
    return {
      ok: false,
      callsExecuted,
      rawToolBytes,
      returnedBytes: 0,
      estimatedSavedBytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
