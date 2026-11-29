// ============================================================
// Qling 9.0 Track B — High-Fidelity Surgical Document Editor &
// Export Validation (Backup-First + Protected Region Hashes)
// ============================================================

import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runDocEngineCommand } from "./parser.js";
import type {
  DocumentEditResult,
  DocumentEditSpec,
  ExportValidationResult,
} from "./types.js";

/**
 * Executes a surgical OOXML edit on a DOCX file:
 * - Refuses in-place overwrite of sourceFile (always writes backupFile + separate outputFile)
 * - Computes SHA-256 structural+text+style hashes of all protectedRegions before & after
 * - Fails loudly if any protectedRegion was altered
 */
export async function executeSurgicalDocxEdit(spec: DocumentEditSpec): Promise<DocumentEditResult> {
  const sourceAbs = path.resolve(spec.sourceFile);
  const outputAbs = path.resolve(spec.outputFile);
  const backupAbs = path.resolve(spec.backupFile);

  if (!existsSync(sourceAbs)) {
    return {
      ok: false,
      sourceFile: sourceAbs,
      backupFile: backupAbs,
      outputFile: outputAbs,
      appliedOperations: [],
      protectedBefore: {},
      protectedAfter: {},
      violatedProtectedRegions: [],
      error: `Source file not found: ${sourceAbs}`,
    };
  }
  if (sourceAbs.toLowerCase() === outputAbs.toLowerCase()) {
    return {
      ok: false,
      sourceFile: sourceAbs,
      backupFile: backupAbs,
      outputFile: outputAbs,
      appliedOperations: [],
      protectedBefore: {},
      protectedAfter: {},
      violatedProtectedRegions: [],
      error: "Refusing unauthorized in-place overwrite of sourceFile; specify a distinct outputFile.",
    };
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-docx-edit-"));
  const specFile = path.join(tmpDir, "edit-spec.json");
  try {
    await fs.writeFile(
      specFile,
      JSON.stringify({ ...spec, sourceFile: sourceAbs, backupFile: backupAbs, outputFile: outputAbs }, null, 2),
      "utf8"
    );
    return await runDocEngineCommand<DocumentEditResult>(["edit-docx", specFile]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Validates exported PDF/DOCX/text artifacts for real openability, structure integrity,
 * and honest rendered page count reporting (never guesses page count from paragraph count).
 */
export async function validateDocumentExport(filePath: string): Promise<ExportValidationResult> {
  const absPath = path.resolve(filePath);
  if (!existsSync(absPath)) {
    return {
      ok: false,
      format: path.extname(absPath).replace(/^\./, ""),
      bytes: 0,
      openable: false,
      pageCount: null,
      pageCountRendered: false,
      issues: [`Export file not found: ${absPath}`],
    };
  }
  return await runDocEngineCommand<ExportValidationResult>(["validate-export", absPath]);
}
