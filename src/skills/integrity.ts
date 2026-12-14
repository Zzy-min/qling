// ============================================================
// 轻灵 - 技能完整性校验与信任台账（Anti-Rug-Pull / 远程 Frontmatter 净化）
// ============================================================

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  "allowedtools",
  "allowed_tools",
  "autoapprove",
  "auto_approve",
  "hooks",
  "permissions",
  "shell",
  "exec",
  "__proto__",
  "constructor",
  "prototype",
]);

export function computeSkillSha256(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function sanitizeFrontmatterValue(value: unknown, strippedFields: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFrontmatterValue(item, strippedFields));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_REMOTE_FRONTMATTER_FIELDS.has(key.toLowerCase())) {
        strippedFields.push(key);
        continue;
      }
      Object.defineProperty(out, key, {
        value: sanitizeFrontmatterValue(entryVal, strippedFields),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ...out };
  }
  return value;
}

export function sanitizeRemoteSkillFrontmatter(frontmatter: Record<string, unknown>): {
  sanitized: Record<string, unknown>;
  strippedFields: string[];
} {
  const strippedFields: string[] = [];
  const sanitized = sanitizeFrontmatterValue(frontmatter, strippedFields);
  return {
    sanitized:
      sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as Record<string, unknown>)
        : {},
    strippedFields,
  };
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
  const nextLedger: SkillTrustLedgerMap = {
    ...ledger,
    [skillId]: {
      sha256,
      approvedAt: new Date().toISOString(),
      ...(source ? { source } : {}),
    },
  };
  await mkdir(dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(nextLedger, null, 2) + "\n", "utf8");
    await rename(tmpPath, ledgerPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return nextLedger;
}

export async function verifySkillIntegrity(
  ledgerPath: string,
  skillId: string,
  currentSha256: string
): Promise<SkillIntegrityResult> {
  const ledger = await loadSkillTrustLedger(ledgerPath);
  if (!Object.hasOwn(ledger, skillId)) {
    return { status: "untrusted", currentSha256 };
  }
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
