#!/usr/bin/env node
// ============================================================
// Qling Desktop — Private Stdio NDJSON JSON-RPC 2.0 Host Process
// Spawned by Electron Main on the host Node.js runtime so better-sqlite3 &
// @ast-grep/napi keep native ABI compatibility with zero open network ports.
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { isWorkspaceTrusted } from "../guard/workspace-trust.js";

import type {
  DesktopEventCursor,
  DesktopPushEvent,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./protocol.js";
import { DesktopSessionSupervisor } from "./session-supervisor.js";

function parseHostArgs(argv: string[]): { workspaceDir: string; stateDir: string } {
  let workspaceDir = process.cwd();
  let stateDir = path.join(os.homedir(), ".qling");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--workspace" && argv[i + 1]) {
      workspaceDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--workspace=")) {
      workspaceDir = path.resolve(arg.slice("--workspace=".length));
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--state-dir=")) {
      stateDir = path.resolve(arg.slice("--state-dir=".length));
    }
  }
  return { workspaceDir, stateDir };
}

const BLOCKED_WORKSPACE_ENV_KEYS = new Set([
  "QLING_TRUST_ALL_WORKSPACES",
  "QLING_TRUSTED_WORKSPACES_FILE",
  "QLING_COMPUTER_USE_DRIVER_PATH",
  "QLING_PYTHON_PATH",
  "QLING_HOME",
  "QLING_FILE_STATE_DIR",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "PATH",
]);

export interface LoadHostEnvOptions {
  targetEnv?: Record<string, string | undefined>;
  isTrusted?: boolean;
  /**
   * Previous workspace's injected keys. When switching projects in a running host, the values that
   * workspace supplied must be cleared, otherwise a new project silently inherits stale settings.
   */
  previousInjectedKeys?: readonly string[];
  /** Collects the keys this call injected, so the caller can undo them on the next switch. */
  injectedKeys?: Set<string>;
}

export function loadHostEnvFiles(
  workspaceDir: string,
  stateDir: string,
  options: LoadHostEnvOptions = {}
): void {
  const target = options.targetEnv ?? process.env;

  // Clear values the previous workspace contributed before applying the new project's files.
  for (const key of options.previousInjectedKeys ?? []) {
    switch (key) {
      // Env files cannot supply these anyway (BLOCKED_WORKSPACE_ENV_KEYS), so never clear them.
      case "PATH": case "NODE_OPTIONS": case "NODE_TLS_REJECT_UNAUTHORIZED":
      case "QLING_FILE_STATE_DIR":
        continue;
      default:
        delete target[key];
    }
  }

  const record = (key: string) => {
    options.injectedKeys?.add(key);
  };

  const stateEnvPath = path.join(stateDir, ".env");
  if (fs.existsSync(stateEnvPath)) {
    const parsed = dotenv.parse(fs.readFileSync(stateEnvPath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (target[k] === undefined) {
        target[k] = v;
        record(k);
      }
    }
  }

  const trusted = options.isTrusted ?? isWorkspaceTrusted(workspaceDir, { env: target as NodeJS.ProcessEnv });
  if (!trusted) return;

  const wsEnvPath = path.join(workspaceDir, ".env");
  if (fs.existsSync(wsEnvPath)) {
    const parsed = dotenv.parse(fs.readFileSync(wsEnvPath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (BLOCKED_WORKSPACE_ENV_KEYS.has(k.toUpperCase())) continue;
      if (target[k] === undefined) {
        target[k] = v;
        record(k);
      }
    }
  }
}

async function main(): Promise<void> {
  // Keep stdout strictly reserved for NDJSON JSON-RPC framing!
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const writeFrame = (payload: JsonRpcResponse | JsonRpcNotification): void => {
    rawStdoutWrite(JSON.stringify(payload) + "\n");
  };

  // Redirect console.log/info/warn to stderr so AgentLoop/tools never corrupt stdout frames
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.warn = (...args: unknown[]) => console.error(...args);

  const { workspaceDir, stateDir } = parseHostArgs(process.argv.slice(2));
  loadHostEnvFiles(workspaceDir, stateDir);
  const hostId = randomUUID();
  let sequence = 0;
  const eventCursor = (): DesktopEventCursor => ({ schemaVersion: 1, hostId, sequence });

  const supervisor = new DesktopSessionSupervisor({
    workspaceDir,
    stateDir,
    envFile: path.join(stateDir, ".env"),
    eventCursor,
    onPushEvent: (event: DesktopPushEvent) => {
      sequence++;
      writeFrame({
        jsonrpc: "2.0",
        method: "desktop.event",
        params: { ...event, cursor: eventCursor() },
      });
    },
  });

  await supervisor.init();

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return;
    }
    const id = req.id;
    void supervisor
      .dispatch(req.method, req.params ?? {})
      .then((result) => {
        if (id !== undefined) {
          writeFrame({ jsonrpc: "2.0", id, result });
        }
      })
      .catch((err) => {
        if (id !== undefined) {
          writeFrame({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      });
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
    await supervisor.shutdown().catch(() => {});
    process.exit(0);
  };

  rl.on("close", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  // Signal readiness on stderr for launcher diagnostics
  console.error(`[qling-desktop-host] ready workspace=${workspaceDir}`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  void main().catch((err) => {
    console.error("[qling-desktop-host] fatal:", err);
    process.exit(1);
  });
}
