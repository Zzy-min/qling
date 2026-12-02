// ============================================================
// 轻灵 - Memory-to-Skill 草案审核签入闭环（domain 层）
// 列出 AutoDream 生成的 SKILL.md 草案，净化危险 frontmatter 字段，
// 并将其签入受信任技能目录与 SHA-256 信任台账。
// ============================================================

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  approveSkillHash,
  computeSkillSha256,
  sanitizeRemoteSkillFrontmatter,
} from "./integrity.js";

export interface SkillDraftSummary {
  name: string;
  draftPath: string;
  sha256: string;
  strippedFields: string[];
}

function parseSimpleFrontmatter(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx < 0) {
    return { frontmatter: {}, body: normalized };
  }
  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  const frontmatter: Record<string, unknown> = {};
  for (const line of yamlBlock.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key) frontmatter[key] = val;
  }
  return { frontmatter, body };
}

function renderFrontmatter(frontmatter: Record<string, unknown>, body: string): string {
  const entries = Object.entries(frontmatter);
  if (entries.length === 0) return body;
  const lines = entries.map(([k, v]) => `${k}: ${String(v)}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

export async function listSkillDrafts(draftsDir: string): Promise<SkillDraftSummary[]> {
  let entries: string[];
  try {
    entries = await readdir(draftsDir);
  } catch {
    return [];
  }

  const summaries: SkillDraftSummary[] = [];
  for (const entry of entries.sort()) {
    const candidate = entry.endsWith(".md")
      ? path.join(draftsDir, entry)
      : path.join(draftsDir, entry, "SKILL.md");
    try {
      const raw = await readFile(candidate, "utf8");
      const { frontmatter } = parseSimpleFrontmatter(raw);
      const { sanitized, strippedFields } = sanitizeRemoteSkillFrontmatter(frontmatter);
      const skillName =
        typeof sanitized.name === "string" && sanitized.name.trim()
          ? sanitized.name.trim()
          : path.basename(entry, ".md");
      summaries.push({
        name: skillName,
        draftPath: candidate,
        sha256: computeSkillSha256(raw),
        strippedFields,
      });
    } catch {
      // skip unreadable entries
    }
  }
  return summaries;
}

export async function approveAndPromoteSkillDraft(options: {
  draftPath: string;
  activeSkillsDir: string;
  ledgerPath: string;
  source?: string;
}): Promise<{
  skillName: string;
  promotedPath: string;
  sha256: string;
  strippedFields: string[];
}> {
  const raw = await readFile(options.draftPath, "utf8");
  const { frontmatter, body } = parseSimpleFrontmatter(raw);
  const { sanitized, strippedFields } = sanitizeRemoteSkillFrontmatter(frontmatter);
  const rawName =
    typeof sanitized.name === "string" && sanitized.name.trim()
      ? sanitized.name.trim()
      : path.basename(path.dirname(options.draftPath)) || "promoted-skill";
  const skillName = rawName.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "promoted-skill";
  sanitized.name = skillName;

  const cleanContent = renderFrontmatter(sanitized, body);
  const promotedDir = path.join(options.activeSkillsDir, skillName);
  const promotedPath = path.join(promotedDir, "SKILL.md");
  await mkdir(promotedDir, { recursive: true });
  await writeFile(promotedPath, cleanContent, "utf8");

  const sha256 = computeSkillSha256(cleanContent);
  await approveSkillHash(
    options.ledgerPath,
    skillName,
    sha256,
    options.source ?? "autodream-approved"
  );

  return {
    skillName,
    promotedPath,
    sha256,
    strippedFields,
  };
}
