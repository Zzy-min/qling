import { writeFile, mkdir } from "fs/promises";
import { basename, dirname, resolve } from "path";
import { ToolDefinition, ToolResult } from "../types.js";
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
import { resolveSandboxDriver } from "../guard/sandbox-driver.js";

const MAX_WRITE_BYTES = 256 * 1024; // 256KB

export { isRootDiagnosticArtifact } from "../diagnostic-artifact.js";

export const writeTool: ToolDefinition = {
  name: "write",
  description:
    "Create or overwrite a file with given content. Parent directories are created automatically. Use for code, config, markdown, scripts, or any text files.",
  longDescription: `创建或覆盖文件。**会修改磁盘文件**。

**使用场景**:
- 写入源代码文件（.ts, .js, .py, .java）
- 写入配置文件（.json, .yaml, .env）
- 写入 Markdown 文档（README.md, DESIGN.md）
- 写入脚本文件（.sh, .ps1）

**行为**:
- 父目录不存在时自动创建（recursive: true）
- 文件已存在时**覆盖**（无确认，无备份）
- 返回成功消息（含写入路径）

**危险警告**:
- 覆盖系统文件（如 /etc/hosts）可能造成严重后果
- 建议先 read 检查现有内容
- Hook 会拦截可疑的目标路径

**写入大文件**:
- 单次写入建议不超过 50KB
- 超大文件建议分多次写入`,
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Absolute or relative path to the file (directories created automatically)",
      },
      content: {
        type: "string",
        description: "The complete content to write to the file",
      },
    },
    required: ["path", "content"],
  },
  paramSchema: {
    path: {
      type: "string",
      description: "目标文件路径。父目录不存在时会自动创建。相对路径以当前工作目录为基准。",
      minLength: 1,
    },
    content: {
      type: "string",
      description: "要写入的完整文件内容。建议不超过 50KB。超大型文件建议分多次写入。",
    },
  },
  examples: [
    'write path="src/utils.ts" content="export const foo = 1;"',
    'write path="config.json" content=\'{"version": "1.0"}\'',
    'write path="scripts/deploy.sh" content="#!/bin/bash\\necho done"',
  ],
  seeAlso: ["read", "bash"],
  scenes: ["coding", "data"],
  priority: 9, // 写入也是高频
  readOnly: false,
  destructive: false, // write 覆盖文件不等于破坏性（是预期行为）
  concurrencySafe: false,
  dangerousPatterns: [
    "/etc/passwd",
    "/etc/shadow",
    "/etc/sudoers",
    "C:\\Windows\\System32",
    "/sys/",
    "/proc/",
  ],
  effortHint: "medium",
};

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
    const { driver } = resolveSandboxDriver();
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
