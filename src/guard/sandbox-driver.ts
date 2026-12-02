// ============================================================
// 轻灵 - v2.0 可插拔 OS 沙箱接口骨架（core-services 层）
// 当前默认实现为 SoftPathSandboxDriver；预留 mxc-process / mxc-session / docker-microvm 契约。
// ============================================================

import path from "node:path";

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
  requestedKind?: SandboxDriverKind,
  env: NodeJS.ProcessEnv = process.env
): {
  driver: SandboxDriver;
  requestedKind: SandboxDriverKind;
  fallbackApplied: boolean;
} {
  const raw = (requestedKind ?? env.QLING_SANDBOX_DRIVER ?? "soft-path") as SandboxDriverKind;
  const normalized: SandboxDriverKind =
    raw === "mxc-process" || raw === "mxc-session" || raw === "docker-microvm"
      ? raw
      : "soft-path";

  if (normalized === "soft-path") {
    return {
      driver: new SoftPathSandboxDriver(),
      requestedKind: "soft-path",
      fallbackApplied: false,
    };
  }

  // v1.6 falls back cleanly to SoftPathSandboxDriver until v2.0 OS isolation backends ship.
  return {
    driver: new SoftPathSandboxDriver(),
    requestedKind: normalized,
    fallbackApplied: true,
  };
}
