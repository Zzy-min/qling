// ============================================================
// Phase F1: AAIF Agent Skills 规范校验器（6 个标准 Frontmatter 字段 + 渐进式披露估算）
// ============================================================

export interface AaifSkillFrontmatter {
  name?: string;
  description?: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string> | string;
  "allowed-tools"?: string | string[];
}

export interface AaifValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  frontmatter: AaifSkillFrontmatter;
  startupTokenEstimate: number;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KNOWN_AAIF_FIELDS = new Set([
  "name",
  "description",
  "license",
  "compatibility",
  "metadata",
  "allowed-tools",
]);

function parseYamlFrontmatterBlock(content: string): {
  raw: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
} {
  const normalized = String(content ?? "").replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { raw: {}, body: normalized, hasFrontmatter: false };
  }
  const yamlText = match[1];
  const body = match[2];
  const raw: Record<string, unknown> = {};
  let currentMapKey: string | null = null;

  for (const line of yamlText.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const nested = /^\s{2,}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (nested && currentMapKey) {
      const target = (raw[currentMapKey] as Record<string, string>) ?? {};
      target[nested[1]] = nested[2].replace(/^["']|["']$/g, "").trim();
      raw[currentMapKey] = target;
      continue;
    }
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!top) continue;
    const key = top[1].trim();
    const val = top[2].trim();
    if (!val) {
      currentMapKey = key;
      raw[key] = {};
    } else {
      currentMapKey = null;
      raw[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  return { raw, body, hasFrontmatter: true };
}

export function validateAaifSkillMarkdown(content: string): AaifValidationResult {
  const { raw, body, hasFrontmatter } = parseYamlFrontmatterBlock(content);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!hasFrontmatter) {
    errors.push("Missing YAML frontmatter block delimited by ---");
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";

  if (!name) errors.push("AAIF required field missing: name");
  else if (!SLUG_RE.test(name)) {
    errors.push(`AAIF invalid skill name '${name}' (must match ^[a-z0-9][a-z0-9-]{0,63}$)`);
  }

  if (!description) errors.push("AAIF required field missing: description");
  else if (description.length > 1024) {
    warnings.push("description exceeds 1024 chars; progressive disclosure recommends concise summary");
  }

  if (raw.license !== undefined && typeof raw.license !== "string") {
    errors.push("AAIF field 'license' must be a string");
  }
  if (raw.compatibility !== undefined && typeof raw.compatibility !== "string") {
    errors.push("AAIF field 'compatibility' must be a string");
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_AAIF_FIELDS.has(key)) {
      warnings.push(`Non-standard frontmatter key '${key}' (AAIF standard: name, description, license, compatibility, metadata, allowed-tools)`);
    }
  }

  if (!body.trim()) {
    warnings.push("SKILL.md markdown body is empty");
  }

  const startupChars = name.length + description.length;
  const startupTokenEstimate = Math.max(1, Math.ceil(startupChars / 3.5));
  if (startupTokenEstimate > 150) {
    warnings.push(`Startup disclosure (${startupTokenEstimate} est. tokens) exceeds ~150 token budget`);
  }

  const frontmatter: AaifSkillFrontmatter = {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(typeof raw.license === "string" ? { license: raw.license } : {}),
    ...(typeof raw.compatibility === "string" ? { compatibility: raw.compatibility } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata as Record<string, string> | string } : {}),
    ...(raw["allowed-tools"] !== undefined
      ? { "allowed-tools": raw["allowed-tools"] as string | string[] }
      : {}),
  };

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    frontmatter,
    startupTokenEstimate,
  };
}
