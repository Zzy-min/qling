// ============================================================
// Qling Desktop — Host Environment Loader (adapters 层)
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";
import dotenv from "dotenv";
import { isWorkspaceTrusted } from "../guard/workspace-trust.js";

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

  for (const key of options.previousInjectedKeys ?? []) {
    switch (key) {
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
