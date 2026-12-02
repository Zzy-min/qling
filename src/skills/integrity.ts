// ============================================================
// 轻灵 - 技能完整性校验与信任台账（Anti-Rug-Pull / 远程 Frontmatter 净化）
// ============================================================

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface SkillTrustEntry {
  sha256: string;
  approvedAt: string;
  source?: string;
}

export type SkillTrustLedgerMap = Record<string, SkillTrustEntry>;

export interface SkillIntegrityResult {
  status: "trusted" | "untrusted" | "drifted";
  currentSha256: string;
  expectedSha256?: string;
}

const DANGEROUS_REMOTE_FRONTMATTER_FIELDS = new Set([
  "allowedTools",
  "allowed_tools",
  "autoApprove",
  "auto_approve",
  "hooks",
  "permissions",
  "shell",
  "exec",
]);

export function computeSkillSha256(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function sanitizeRemoteSkillFrontmatter(frontmatter: Record<string, unknown>): {
  sanitized: Record<string, unknown>;
  strippedFields: string[];
} {
  const sanitized: Record<string, unknown> = {};
  const strippedFields: string[] = [];

  for (const [key, value] of Object.entries(frontmatter)) {
    if (DANGEROUS_REMOTE_FRONTMATTER_FIELDS.has(key)) {
      strippedFields.push(key);
      continue;
    }
    sanitized[key] = value;
  }

  return { sanitized, strippedFields };
}

export async function loadSkillTrustLedger(ledgerPath: string): Promise<SkillTrustLedgerMap> {
  try {
    const raw = await readFile(ledgerPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as SkillTrustLedgerMap;
  } catch {
    return {};
  }
}

export async function approveSkillHash(
  ledgerPath: string,
  skillId: string,
  sha256: string,
  source?: string
): Promise<SkillTrustLedgerMap> {
  const ledger = await loadSkillTrustLedger(ledgerPath);
  ledger[skillId] = {
    sha256,
    approvedAt: new Date().toISOString(),
    ...(source ? { source } : {}),
  };
  await mkdir(dirname(ledgerPath), { recursive: true });
  await writeFile(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", "utf8");
  return ledger;
}

export async function verifySkillIntegrity(
  ledgerPath: string,
  skillId: string,
  currentSha256: string
): Promise<SkillIntegrityResult> {
  const ledger = await loadSkillTrustLedger(ledgerPath);
  const existing = ledger[skillId];
  if (!existing || typeof existing.sha256 !== "string") {
    return { status: "untrusted", currentSha256 };
  }
  if (existing.sha256 !== currentSha256) {
    return {
      status: "drifted",
      currentSha256,
      expectedSha256: existing.sha256,
    };
  }
  return {
    status: "trusted",
    currentSha256,
    expectedSha256: existing.sha256,
  };
}
