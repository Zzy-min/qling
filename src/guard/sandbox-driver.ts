// ============================================================
// 轻灵 - v2.0 可插拔 OS 沙箱接口骨架（core-services 层）
// 当前默认实现为 SoftPathSandboxDriver；预留 mxc-process / mxc-session / docker-microvm 契约。
// ============================================================

import path from "node:path";
import {
  detectMxcRuntime,
  detectOsContainerRuntime,
  MxcSandboxDriver,
} from "./mxc-sandbox-adapter.js";

export type SandboxDriverKind =
  | "soft-path"
  | "mxc-process"
  | "mxc-session"
  | "docker-microvm";

export interface SandboxCapabilities {
  kind: SandboxDriverKind;
  osIsolated: boolean;
  networkProxySupported: boolean;
  sessionIsolated: boolean;
  available: boolean;
  note?: string;
}

export interface SandboxPathCheck {
  allowed: boolean;
  resolvedPath: string;
  reason?: string;
}

export interface SandboxDriver {
  readonly kind: SandboxDriverKind;
  capabilities(): SandboxCapabilities;
  checkWritePath(
    targetPath: string,
    workspaceDir: string,
    options?: { allowSensitive?: boolean }
  ): SandboxPathCheck;
}

function normalizeForPlatform(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const SENSITIVE_BASENAMES = new Set([".env", ".env.local", ".env.production", ".env.development"]);

export class SoftPathSandboxDriver implements SandboxDriver {
  readonly kind: SandboxDriverKind = "soft-path";

  capabilities(): SandboxCapabilities {
    return {
      kind: "soft-path",
      osIsolated: false,
      networkProxySupported: false,
      sessionIsolated: false,
      available: true,
      note: "Workspace path containment & sensitive file check (v1.6 baseline)",
    };
  }

  checkWritePath(
    targetPath: string,
    workspaceDir: string,
    options?: { allowSensitive?: boolean }
  ): SandboxPathCheck {
    const resolvedTarget = path.resolve(workspaceDir, targetPath);
    const normTarget = normalizeForPlatform(resolvedTarget);
    const normWorkspace = normalizeForPlatform(workspaceDir);
    const rel = path.relative(normWorkspace, normTarget);

    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      const base = path.basename(resolvedTarget).toLowerCase();
      if (!options?.allowSensitive && (SENSITIVE_BASENAMES.has(base) || base.startsWith(".env."))) {
        return {
          allowed: false,
          resolvedPath: resolvedTarget,
          reason: `sensitive_file_blocked:${base}`,
        };
      }
      return {
        allowed: true,
        resolvedPath: resolvedTarget,
      };
    }

    return {
      allowed: false,
      resolvedPath: resolvedTarget,
      reason: "outside_workspace_boundary",
    };
  }
}

export function resolveSandboxDriver(
  requestedKind?: SandboxDriverKind | "auto",
  env: NodeJS.ProcessEnv = process.env
): {
  driver: SandboxDriver;
  requestedKind: SandboxDriverKind;
  fallbackApplied: boolean;
} {
  const raw = (requestedKind ?? env.QLING_SANDBOX_DRIVER ?? "auto") as SandboxDriverKind | "auto";
  const normalized: SandboxDriverKind | "auto" =
    raw === "auto" || raw === "mxc-process" || raw === "mxc-session" || raw === "docker-microvm"
      ? raw
      : "soft-path";

  if (normalized === "auto") {
    const mxc = detectMxcRuntime(env);
    if (mxc.available) {
      return {
        driver: new MxcSandboxDriver("mxc-process", mxc),
        requestedKind: "mxc-process",
        fallbackApplied: false,
      };
    }
    const container = detectOsContainerRuntime(env);
    if (container.available) {
      return {
        driver: new MxcSandboxDriver("docker-microvm", container),
        requestedKind: "docker-microvm",
        fallbackApplied: false,
      };
    }
    return {
      driver: new SoftPathSandboxDriver(),
      requestedKind: "soft-path",
      fallbackApplied: false,
    };
  }

  if (normalized === "soft-path") {
    return {
      driver: new SoftPathSandboxDriver(),
      requestedKind: "soft-path",
      fallbackApplied: false,
    };
  }

  if (normalized === "mxc-process" || normalized === "mxc-session") {
    const detection = detectMxcRuntime(env);
    if (detection.available) {
      return {
        driver: new MxcSandboxDriver(normalized, detection),
        requestedKind: normalized,
        fallbackApplied: false,
      };
    }
  }

  if (normalized === "docker-microvm") {
    const detection = detectOsContainerRuntime(env);
    if (detection.available) {
      return {
        driver: new MxcSandboxDriver(normalized, detection),
        requestedKind: normalized,
        fallbackApplied: false,
      };
    }
  }

  // Falls back cleanly to SoftPathSandboxDriver when OS isolation runtime is unavailable.
  return {
    driver: new SoftPathSandboxDriver(),
    requestedKind: normalized,
    fallbackApplied: true,
  };
}
