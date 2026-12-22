// ============================================================
// 轻灵 - Code Execution with MCP（domain 层）
// 使用独立的 `node --permission` 受限子进程沙箱（无 fs/child/env 权限，彻底替代不安全的 node:vm），
// 通过 NDJSON IPC 将多步 MCP 工具调用在沙箱内聚合，显著降低上下文 Token 膨胀。
// ============================================================

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { watchDeadline } from "../utils/deadline.js";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { MCPRegistry } from "./registry.js";
import type { McpToolCaller } from "./inner-call-gate.js";
import { toolError } from "../utils/tool-errors.js";

export interface McpCodeExecutionOptions {
  signal?: AbortSignal;
  registry: Pick<MCPRegistry, "callTool">;
  /** Host authorization gate; without it inner calls fail closed. */
  callTool?: McpToolCaller;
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

function buildWorkerBootstrap(): string {
  return `"use strict";
const IPC_TOKEN = String(process.env.QLING_IPC_TOKEN || "");
delete process.env.QLING_IPC_TOKEN;
const Module = require("node:module");
const _call = Function.prototype.call;
const _setHas = Set.prototype.has;
const _strSplit = String.prototype.split;
const _strTrim = String.prototype.trim;
const _strReplace = String.prototype.replace;
const _mapGet = Map.prototype.get;
const _mapSet = Map.prototype.set;
const _mapDel = Map.prototype.delete;
const _Error = Error;
const _Promise = Promise;
const _defineProperty = Object.defineProperty;
const BLOCKED_MODULES = new Set([
  "http", "https", "http2", "net", "tls", "dgram", "dns",
  "child_process", "worker_threads", "cluster",
  "fs", "fs/promises",
  "module", "vm", "inspector", "inspector/promises",
  "process", "v8", "repl", "trace_events", "diagnostics_channel", "async_hooks"
]);
function normalizeModuleName(specifier) {
  const raw = _call.call(_strSplit, String(specifier || ""), /[?#]/, 1)[0];
  const trimmed = _call.call(_strTrim, raw);
  return _call.call(_strReplace, trimmed, /^node:/, "");
}
function isBlockedModule(specifier) {
  return _call.call(_setHas, BLOCKED_MODULES, normalizeModuleName(specifier));
}
const sendIpc = typeof process.send === "function" ? process.send.bind(process) : null;
const onIpc = process.on.bind(process, "message");
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (isBlockedModule(request)) {
    throw new _Error("SANDBOX_MODULE_BLOCKED:" + request);
  }
  return origLoad.apply(this, arguments);
};
if (typeof Module.registerHooks === "function") {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isBlockedModule(specifier)) {
        throw new _Error("SANDBOX_MODULE_BLOCKED:" + specifier);
      }
      return nextResolve(specifier, context);
    }
  });
}
if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltin = process.getBuiltinModule.bind(process);
  process.getBuiltinModule = function (name) {
    if (isBlockedModule(name)) {
      throw new _Error("SANDBOX_MODULE_BLOCKED:" + name);
    }
    return origGetBuiltin(name);
  };
}
for (const bindingKey of ["binding", "_linkedBinding"]) {
  if (typeof process[bindingKey] === "function") {
    try {
      _defineProperty(process, bindingKey, {
        value: (name) => { throw new _Error("SANDBOX_BINDING_BLOCKED:" + name); },
        writable: false,
        configurable: false,
      });
    } catch { /* ignore */ }
  }
}
try {
  _defineProperty(process, "send", {
    value: () => { throw new _Error("SANDBOX_IPC_BLOCKED"); },
    writable: false,
    configurable: false,
  });
} catch { /* ignore */ }
for (const key of ["fetch", "WebSocket", "EventSource"]) {
  try {
    _defineProperty(globalThis, key, {
      value: () => { throw new _Error("SANDBOX_NETWORK_BLOCKED:" + key); },
      writable: false,
      configurable: false,
    });
  } catch {
    /* non-configurable global */
  }
}
let nextId = 1;
const pending = new Map();
const mcp = Object.freeze({
  call(serverName, toolName, args = {}) {
    return new _Promise((resolve, reject) => {
      const id = nextId++;
      _call.call(_mapSet, pending, id, { resolve, reject });
      if (sendIpc) sendIpc({ __qlingToken: IPC_TOKEN, type: "mcp_call", id, serverName, toolName, args });
      else reject(new _Error("SANDBOX_IPC_UNAVAILABLE"));
    });
  }
});
onIpc(async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "mcp_result") {
    const entry = _call.call(_mapGet, pending, msg.id);
    if (!entry) return;
    _call.call(_mapDel, pending, msg.id);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new _Error(msg.error || "MCP call failed"));
    return;
  }
  if (msg.type === "run") {
    try {
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFn("mcp", String(msg.code || ""));
      const value = await fn(mcp);
      if (sendIpc) sendIpc({ __qlingToken: IPC_TOKEN, type: "done", ok: true, result: value === undefined ? null : value });
    } catch (err) {
      if (sendIpc) sendIpc({ __qlingToken: IPC_TOKEN, type: "done", ok: false, error: err && err.message ? err.message : String(err) });
    }
  }
});
`;
}

export async function executeMcpProgram(
  code: string,
  options: McpCodeExecutionOptions
): Promise<McpCodeExecutionResult> {
  if (options.signal?.aborted || options.killSwitch?.isActive()) {
    return {
      ok: false,
      callsExecuted: 0,
      rawToolBytes: 0,
      returnedBytes: 0,
      estimatedSavedBytes: 0,
      error: options.signal?.aborted ? "TOOL_CANCELED" : "KILL_SWITCH_ACTIVE",
    };
  }

  const maxCalls = Math.max(1, Math.min(64, Math.floor(options.maxCalls ?? 16))) || 16;
  const timeoutMs = Math.max(200, Math.min(30_000, Math.floor(options.timeoutMs ?? 5000))) || 5000;
  const allowlist = options.allowedTools
    ? new Set(options.allowedTools.map((t) => t.trim()))
    : null;
  const callTool: McpToolCaller = options.callTool ?? (async (serverName, toolName) =>
    toolError(
      "MCP_INNER_GATE_MISSING",
      `no host authorization gate configured for ${serverName}/${toolName}`,
      { category: "permission" },
    ));

  let callsExecuted = 0;
  let rawToolBytes = 0;

  const ipcToken = randomBytes(16).toString("hex");
  return new Promise<McpCodeExecutionResult>((resolve) => {
    const child = spawn(
      process.execPath,
      ["--permission", "-e", buildWorkerBootstrap()],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { NODE_ENV: "qling-mcp-sandbox", QLING_IPC_TOKEN: ipcToken },
        windowsHide: true,
      }
    );

    let settled = false;
    let stderrBuf = "";

    const calls = new AbortController();
    const finish = (outcome: McpCodeExecutionResult) => {
      if (settled) return;
      settled = true;
      dispose();
      calls.abort();
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        // ignore already exited
      }
      resolve(outcome);
    };

    const dispose = watchDeadline({ signal: options.signal, timeoutMs, unref: true }, why => {
      finish({
        ok: false,
        callsExecuted,
        rawToolBytes,
        returnedBytes: 0,
        estimatedSavedBytes: 0,
        error: why === "abort" ? "TOOL_CANCELED" : `MCP code execution timed out after ${timeoutMs}ms`,
      });
    });

    const handleChildMessage = async (msg: Record<string, unknown>) => {
      if (settled) return;
      if (msg.type === "mcp_call") {
        const id = msg.id;
        const serverName = String(msg.serverName ?? "");
        const toolName = String(msg.toolName ?? "");
        const args =
          msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
            ? (msg.args as Record<string, unknown>)
            : {};
        try {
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
          const res = await callTool(serverName, toolName, args, calls.signal);
          if (settled) return;
          const outputText = String(res.output ?? "");
          rawToolBytes += Buffer.byteLength(outputText, "utf8");
          if (res.is_error) {
            throw new Error(outputText || `MCP tool error: ${qualified}`);
          }
          let parsedValue: unknown = outputText;
          try {
            parsedValue = JSON.parse(outputText);
          } catch {
            // keep raw string
          }
          if (child.connected) {
            child.send({ type: "mcp_result", id, ok: true, value: parsedValue });
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!settled && child.connected) {
            child.send({ type: "mcp_result", id, ok: false, error: errMsg });
          }
        }
        return;
      }

      if (msg.type === "done") {
        if (msg.ok) {
          const serialized = JSON.stringify(msg.result ?? null) ?? "null";
          const returnedBytes = Buffer.byteLength(serialized, "utf8");
          const hostResult = serialized === "null" ? undefined : JSON.parse(serialized);
          finish({
            ok: true,
            result: hostResult,
            callsExecuted,
            rawToolBytes,
            returnedBytes,
            estimatedSavedBytes: Math.max(0, rawToolBytes - returnedBytes),
          });
        } else {
          finish({
            ok: false,
            callsExecuted,
            rawToolBytes,
            returnedBytes: 0,
            estimatedSavedBytes: 0,
            error: String(msg.error ?? "Execution failed"),
          });
        }
      }
    };

    // Receive protocol frames strictly over the out-of-band IPC channel;
    // drain child stdout so user console output cannot spoof frames or stall the pipe.
    child.stdout?.resume();
    child.on("message", (msg: unknown) => {
      if (
        msg &&
        typeof msg === "object" &&
        !Array.isArray(msg) &&
        (msg as Record<string, unknown>).__qlingToken === ipcToken
      ) {
        void handleChildMessage(msg as Record<string, unknown>).catch((err) => {
          finish({
            ok: false,
            callsExecuted,
            rawToolBytes,
            returnedBytes: 0,
            estimatedSavedBytes: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        callsExecuted,
        rawToolBytes,
        returnedBytes: 0,
        estimatedSavedBytes: 0,
        error: err.message,
      });
    });

    child.on("exit", (exitCode) => {
      if (!settled) {
        finish({
          ok: false,
          callsExecuted,
          rawToolBytes,
          returnedBytes: 0,
          estimatedSavedBytes: 0,
          error: stderrBuf.trim() || `Sandbox worker exited unexpectedly (${exitCode ?? "null"})`,
        });
      }
    });

    child.send({ type: "run", code });
  });
}
