// ============================================================
// 轻灵 - read 工具
// ============================================================

import { readFile, stat } from "fs/promises";
import { DEFAULT_READ_LINES, MAX_READ_LINES } from "./manifest.js";
import { createHash } from "node:crypto";
import { ToolResult } from "../types.js";
import { getErrorMessage, toolError, toolSuccess } from "./error-utils.js";
import { getRuntimeRootsFromEnv, isWithinAllowedRoots, resolveToolPath } from "../runtime-paths.js";
import { markSkillReadInReview } from "../skills/skill-manager.js";

const MAX_READ_BYTES = 2 * 1024 * 1024; // 2MB

export { readTool } from "./manifest.js";

export async function runRead(args: {
  path: string;
  offset?: number;
  limit?: number;
}): Promise<ToolResult> {
  const filePath = String(args.path ?? "").trim();
  if (!filePath) {
    return toolError("READ_INVALID_PATH", "path is required");
  }
  const roots = getRuntimeRootsFromEnv();
  const resolvedPath = resolveToolPath(filePath, roots, "workspace");
  if (!isWithinAllowedRoots(resolvedPath, roots)) {
    return toolError("READ_OUTSIDE_ALLOWED_ROOT", `${resolvedPath} is outside allowed roots`);
  }

  const offset = Math.max(0, (args.offset ?? 1) - 1);
  const limit = Math.min(MAX_READ_LINES, Math.max(1, args.limit ?? DEFAULT_READ_LINES));

  try {
    const stats = await stat(resolvedPath);
    if (!stats.isFile()) {
      return toolError("READ_NOT_FILE", `${resolvedPath} is not a file`);
    }
    if (stats.size > MAX_READ_BYTES) {
      return toolError(
        "READ_FILE_TOO_LARGE",
        `${resolvedPath} exceeds ${MAX_READ_BYTES} bytes (current: ${stats.size})`
      );
    }

    const content = await readFile(resolvedPath, "utf-8");
    markSkillReadInReview(resolvedPath);
    if (content.includes("\u0000")) {
      return toolError("READ_BINARY_FILE", `${resolvedPath} appears to be binary`);
    }

    const lines = content.split("\n");
    const selected = lines.slice(offset, offset + limit);
    const hash = createHash("sha256").update(content, "utf8").digest("hex");
    const nextOffset = offset + selected.length < lines.length ? offset + selected.length + 1 : null;
    const header = `[path=${filePath} lines=${offset + 1}-${offset + selected.length}/${lines.length} sha256=${hash}${nextOffset ? ` next_offset=${nextOffset}` : ""}]\n`;

    return toolSuccess(header + selected.join("\n"));
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return toolError("READ_PATH_NOT_FOUND", `${resolvedPath} not found`);
    if (code === "EACCES" || code === "EPERM") {
      return toolError("READ_PERMISSION_DENIED", `permission denied for ${resolvedPath}`);
    }
    return toolError("READ_FAILED", getErrorMessage(err));
  }
}
