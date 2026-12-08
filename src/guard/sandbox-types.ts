// ============================================================
// 轻灵 - OS 沙箱驱动基础类型与 SoftPath 基线实现（core-services 层）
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
