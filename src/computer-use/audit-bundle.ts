// ============================================================
// Phase E1: Windows 内网/财务/Office 可审计证据包（OOXML 校验 + SHA-256 签名清单）
// ============================================================

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface OoxmlValidationResult {
  valid: boolean;
  format: "docx" | "xlsx" | "pptx" | "unknown";
  requiredEntry: string | null;
  errors: string[];
}

export interface AuditArtifactRecord {
  kind: "screenshot" | "deliverable" | "log";
  filePath: string;
  sha256: string;
  sizeBytes: number;
  ooxml?: OoxmlValidationResult;
}

export interface AuditEvidenceManifest {
  version: "1.0";
  bundleId: string;
  createdAt: string;
  taskSummary: string;
  isolationSession: {
    sessionId: string;
    backend: string;
    nonIntrusive: boolean;
  };
  actionsCount: number;
  artifacts: AuditArtifactRecord[];
  manifestSha256: string;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function expectedOoxmlEntry(filePath: string): { format: OoxmlValidationResult["format"]; entry: string | null } {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") return { format: "docx", entry: "word/document.xml" };
  if (ext === ".xlsx") return { format: "xlsx", entry: "xl/workbook.xml" };
  if (ext === ".pptx") return { format: "pptx", entry: "ppt/presentation.xml" };
  return { format: "unknown", entry: null };
}

/**
 * Validates ZIP local header + EOCD signature and checks for OOXML structural entries
 * (`[Content_Types].xml` + format-specific root XML) inside uncompressed/stored or deflated ZIP bytes.
 */
export async function validateOoxmlIntegrity(filePath: string): Promise<OoxmlValidationResult> {
  const { format, entry } = expectedOoxmlEntry(filePath);
  const errors: string[] = [];
  let buf: Buffer;
  try {
    buf = await fs.readFile(filePath);
  } catch (err) {
    return {
      valid: false,
      format,
      requiredEntry: entry,
      errors: [`cannot read file: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (buf.length < 22) {
    errors.push("file too small to be a valid OOXML ZIP container");
    return { valid: false, format, requiredEntry: entry, errors };
  }
  const hasPkHeader = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  if (!hasPkHeader) {
    errors.push("missing ZIP local file header signature (PK\\x03\\x04)");
  }
  const hasEocd = buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (!hasEocd) {
    errors.push("missing ZIP End-Of-Central-Directory (PK\\x05\\x06)");
  }
  if (!buf.includes("[Content_Types].xml")) {
    errors.push("missing [Content_Types].xml entry");
  }
  if (entry && !buf.includes(entry)) {
    errors.push(`missing required OOXML root entry: ${entry}`);
  }

  return {
    valid: errors.length === 0,
    format,
    requiredEntry: entry,
    errors,
  };
}

export async function createAuditEvidenceBundle(options: {
  outputDir: string;
  bundleId?: string;
  taskSummary: string;
  sessionId: string;
  backend?: string;
  nonIntrusive?: boolean;
  screenshots?: string[];
  deliverables?: string[];
  actionLog?: Array<Record<string, unknown>>;
}): Promise<{ manifestPath: string; manifest: AuditEvidenceManifest }> {
  await fs.mkdir(options.outputDir, { recursive: true });
  const bundleId = options.bundleId ?? `audit-${Date.now().toString(36)}`;
  const artifacts: AuditArtifactRecord[] = [];

  for (const shot of options.screenshots ?? []) {
    const bytes = await fs.readFile(shot);
    artifacts.push({
      kind: "screenshot",
      filePath: path.resolve(shot),
      sha256: sha256Hex(bytes),
      sizeBytes: bytes.length,
    });
  }

  for (const file of options.deliverables ?? []) {
    const bytes = await fs.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const ooxml = [".docx", ".xlsx", ".pptx"].includes(ext)
      ? await validateOoxmlIntegrity(file)
      : undefined;
    artifacts.push({
      kind: "deliverable",
      filePath: path.resolve(file),
      sha256: sha256Hex(bytes),
      sizeBytes: bytes.length,
      ...(ooxml ? { ooxml } : {}),
    });
  }

  if (options.actionLog && options.actionLog.length > 0) {
    const logPath = path.join(options.outputDir, "actions.jsonl");
    const logText = options.actionLog.map((row) => JSON.stringify(row)).join("\n") + "\n";
    await fs.writeFile(logPath, logText, "utf8");
    artifacts.push({
      kind: "log",
      filePath: path.resolve(logPath),
      sha256: sha256Hex(logText),
      sizeBytes: Buffer.byteLength(logText, "utf8"),
    });
  }

  const unsignedBody = {
    version: "1.0" as const,
    bundleId,
    createdAt: new Date().toISOString(),
    taskSummary: options.taskSummary,
    isolationSession: {
      sessionId: options.sessionId,
      backend: options.backend ?? "wxc-exec",
      nonIntrusive: options.nonIntrusive !== false,
    },
    actionsCount: options.actionLog?.length ?? 0,
    artifacts,
  };
  const manifestSha256 = sha256Hex(JSON.stringify(unsignedBody));
  const manifest: AuditEvidenceManifest = { ...unsignedBody, manifestSha256 };
  const manifestPath = path.join(options.outputDir, "audit-manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return { manifestPath, manifest };
}

export async function verifyAuditEvidenceBundle(
  bundleDir: string,
): Promise<{ valid: boolean; mismatches: string[] }> {
  const manifestPath = path.join(bundleDir, "audit-manifest.json");
  const raw = await fs.readFile(manifestPath, "utf8");
  const parsed = JSON.parse(raw) as AuditEvidenceManifest;
  const mismatches: string[] = [];

  const { manifestSha256, ...unsignedBody } = parsed;
  if (sha256Hex(JSON.stringify(unsignedBody)) !== manifestSha256) {
    mismatches.push("manifestSha256 mismatch (manifest tampered)");
  }

  for (const art of parsed.artifacts) {
    try {
      const bytes = await fs.readFile(art.filePath);
      if (sha256Hex(bytes) !== art.sha256) {
        mismatches.push(`artifact sha256 mismatch: ${art.filePath}`);
      }
    } catch {
      mismatches.push(`missing artifact file: ${art.filePath}`);
    }
  }

  return { valid: mismatches.length === 0, mismatches };
}
