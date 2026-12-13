import { writeFile, mkdir } from "fs/promises";
import { basename, dirname, resolve } from "path";
import { ToolResult } from "../types.js";
import { isRootDiagnosticArtifact, isUntrackedRootDiagnosticArtifact } from "../diagnostic-artifact.js";
import { getErrorMessage, toolError, toolSuccess } from "./error-utils.js";
import {
  checkSensitiveWriteTarget,
  getRuntimeRootsFromEnv,
  resolveToolPath,
} from "../runtime-paths.js";
import {
  isPathAllowedUnderProfile,
  isWriteBlockedByProfile,
  resolveSandboxProfile,
} from "../runtime/sandbox-profile.js";
import { resolveSandboxDriverAsync } from "../guard/sandbox-driver.js";

const MAX_WRITE_BYTES = 256 * 1024; // 256KB

export { isRootDiagnosticArtifact } from "../diagnostic-artifact.js";

export { writeTool } from "./manifest.js";

const DANGEROUS_PATHS = [
  "/etc/passwd",
  "/etc/shadow",
  "/etc/sudoers",
  "C:\\Windows\\System32",
  "/sys/",
  "/proc/",
];

function isDangerousPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  for (const pattern of DANGEROUS_PATHS) {
    if (normalized.includes(pattern.replace(/\\/g, "/").toLowerCase())) {
      return pattern;
    }
  }
  return null;
}

export async function runWrite(args: {
  path: string;
  content: string;
  __qling_workspace_dir?: string;
}): Promise<ToolResult> {
  const inputPath = String(args.path ?? "").trim();
  if (!inputPath) {
    return toolError("WRITE_INVALID_PATH", "path is required");
  }

  const content = String(args.content ?? "");
  const byteLength = Buffer.byteLength(content, "utf-8");
  if (byteLength > MAX_WRITE_BYTES) {
    return toolError(
      "WRITE_CONTENT_TOO_LARGE",
      `content exceeds ${MAX_WRITE_BYTES} bytes (current: ${byteLength})`
    );
  }

  const roots = getRuntimeRootsFromEnv();
  if (args.__qling_workspace_dir) roots.workspaceDir = resolve(args.__qling_workspace_dir);
  const workspaceResolvedPath = resolveToolPath(inputPath, roots, "workspace");
  const diagnosticArtifact = await isUntrackedRootDiagnosticArtifact(workspaceResolvedPath, content, roots.workspaceDir ?? process.cwd());
  const resolvedPath = diagnosticArtifact
    ? resolve(roots.fileStateDir, "diagnostics", basename(workspaceResolvedPath).replace(/[^A-Za-z0-9._-]/g, "_"))
    : workspaceResolvedPath;
  const profile = resolveSandboxProfile();
  if (isWriteBlockedByProfile(profile)) {
    return toolError(
      "WRITE_SANDBOX_READ_ONLY",
      `sandbox profile "${profile}" blocks all writes (use /sandbox workspace)`,
      { category: "permission" }
    );
  }
  if (!diagnosticArtifact && profile === "workspace") {
    const { driver } = await resolveSandboxDriverAsync();
    const sandboxCheck = driver.checkWritePath(
      resolvedPath,
      roots.workspaceDir ?? process.cwd(),
      { allowSensitive: process.env.QLING_ALLOW_SENSITIVE_WRITE === "1" }
    );
    if (!sandboxCheck.allowed && sandboxCheck.reason === "outside_workspace_boundary") {
      return toolError(
        "WRITE_OUTSIDE_ALLOWED_ROOT",
        `${resolvedPath} is outside sandbox profile "${profile}" (use /sandbox roots|off to relax)`
      );
    }
  }
  if (!diagnosticArtifact && !isPathAllowedUnderProfile(resolvedPath, profile, roots)) {
    return toolError(
      "WRITE_OUTSIDE_ALLOWED_ROOT",
      `${resolvedPath} is outside sandbox profile "${profile}" (use /sandbox roots|off to relax)`
    );
  }

  const sensitive = checkSensitiveWriteTarget(resolvedPath);
  if (sensitive?.blocked) {
    return toolError(sensitive.code, sensitive.reason, { category: "permission" });
  }

  const danger = isDangerousPath(resolvedPath);
  if (danger) {
    return toolError("WRITE_DANGEROUS_PATH", `path "${resolvedPath}" matches dangerous pattern "${danger}"`);
  }

  try {
    await mkdir(dirname(resolvedPath), { recursive: true });
    await writeFile(resolvedPath, content, "utf-8");
    const success = toolSuccess(diagnosticArtifact
      ? `✅ 诊断文件已隔离写入 Qling state: ${resolvedPath}\n该文件不属于工作区交付成果；请用绝对路径运行并在正式验证后结束。`
      : `✅ 文件已写入: ${resolvedPath}`);
    return diagnosticArtifact
      ? { ...success, meta: { diagnosticArtifact: true, diagnosticPath: resolvedPath } }
      : success;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return toolError("WRITE_PERMISSION_DENIED", `permission denied for ${resolvedPath}`);
    }
    return toolError("WRITE_FAILED", getErrorMessage(err));
  }
}
