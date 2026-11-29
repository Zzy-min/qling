// ============================================================
// Qling 9.0 Track B — Evidence Registry, Citation Grounding &
// Cross-Section Contradiction Detection
// ============================================================

import { randomUUID } from "node:crypto";
import type {
  CitationSpan,
  ContradictionFinding,
  DocumentAST,
  EvidenceRecord,
} from "./types.js";

export interface CitationValidationResult {
  valid: boolean;
  issues: string[];
}

/**
 * Verifies that a citation points to a real node, valid page, and grounded text span in the AST.
 * Prevents hallucinated page numbers, fabricated quotes, or wrong source hashes.
 */
export function validateCitation(citation: CitationSpan, ast: DocumentAST): CitationValidationResult {
  const issues: string[] = [];
  if (citation.fileHash !== ast.fileHash) {
    issues.push(`Citation fileHash (${citation.fileHash.slice(0, 10)}) does not match AST fileHash (${ast.fileHash.slice(0, 10)})`);
  }
  const node = ast.nodes.find((n) => n.nodeId === citation.nodeId);
  if (!node) {
    issues.push(`Cited nodeId '${citation.nodeId}' does not exist in parsed AST`);
    return { valid: false, issues };
  }
  if (citation.page !== null && ast.pageCount !== null && (citation.page < 1 || citation.page > ast.pageCount)) {
    issues.push(`Cited page ${citation.page} is out of bounds [1..${ast.pageCount}]`);
  }
  if (citation.page !== null && node.page !== null && citation.page !== node.page) {
    issues.push(`Cited page ${citation.page} does not match node '${node.nodeId}' actual page ${node.page}`);
  }
  const cleanQuote = citation.quote.replace(/\s+/g, " ").trim().toLowerCase();
  const cleanNode = node.text.replace(/\s+/g, " ").trim().toLowerCase();
  if (cleanQuote.length > 0 && !cleanNode.includes(cleanQuote.slice(0, 60))) {
    issues.push(`Cited quote is not grounded in node '${node.nodeId}' text`);
  }
  return { valid: issues.length === 0, issues };
}

export class EvidenceRegistry {
  private readonly records: EvidenceRecord[] = [];

  register(
    claim: string,
    citation: CitationSpan,
    ast: DocumentAST,
    retrievalMethod: EvidenceRecord["retrievalMethod"] = "hybrid"
  ): EvidenceRecord {
    const check = validateCitation(citation, ast);
    const record: EvidenceRecord = {
      evidenceId: `ev_${randomUUID().slice(0, 8)}`,
      claim,
      citation: { ...citation, sectionPath: [...citation.sectionPath] },
      retrievalMethod,
      verified: check.valid,
      timestamp: Date.now(),
    };
    this.records.push(record);
    return record;
  }

  list(): EvidenceRecord[] {
    return this.records.map((r) => ({ ...r, citation: { ...r.citation, sectionPath: [...r.citation.sectionPath] } }));
  }

  verifiedCount(): number {
    return this.records.filter((r) => r.verified).length;
  }

  citationAccuracy(): number {
    if (this.records.length === 0) return 1;
    return Number((this.verifiedCount() / this.records.length).toFixed(4));
  }
}

const METRIC_PATTERNS: Array<{ metric: string; regex: RegExp }> = [
  {
    metric: "market_size",
    regex: /(?:(20\d{2})年?.{0,10})?(?:市场规模|TAM|market\s+size)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(亿元|万美元|亿美元|万元|billion|million|%)/gi,
  },
  {
    metric: "revenue",
    regex: /(?:(20\d{2})年?.{0,10})?(?:预计营收|年营收|总营收|营收|revenue)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(亿元|万美元|亿美元|万元|billion|million|%)/gi,
  },
  {
    metric: "gross_margin",
    regex: /(?:(20\d{2})年?.{0,10})?(?:毛利率|gross\s+margin)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(%)/gi,
  },
  {
    metric: "user_count",
    regex: /(?:(20\d{2})年?.{0,10})?(?:目标客户|付费用户|用户数|active\s+users)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(万|千|家|million|k)?/gi,
  },
];

/**
 * Scans across sections of a DocumentAST to detect numeric/metric inconsistencies.
 * Distinguishes direct conflicts (same metric + same year/unit, different values)
 * from scope differences (different years).
 */
export function detectCrossSectionContradictions(ast: DocumentAST): ContradictionFinding[] {
  const byMetric = new Map<string, ContradictionFinding["occurrences"]>();

  for (const node of ast.nodes) {
    if (node.type === "page_break" || node.type === "figure") continue;
    for (const { metric, regex } of METRIC_PATTERNS) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(node.text)) !== null) {
        const year = match[1] || node.text.slice(Math.max(0, match.index - 16), match.index).match(/(20\d{2})/)?.[1];
        const value = Number(match[2]);
        const unit = (match[3] ?? "").trim().toLowerCase();
        if (!Number.isFinite(value)) continue;
        const list = byMetric.get(metric) ?? [];
        list.push({
          value,
          unit,
          ...(year ? { year } : {}),
          page: node.page,
          sectionPath: [...node.sectionPath],
          nodeId: node.nodeId,
          excerpt: match[0].trim().slice(0, 120),
        });
        byMetric.set(metric, list);
      }
    }
  }

  const findings: ContradictionFinding[] = [];
  for (const [metric, occurrences] of byMetric.entries()) {
    if (occurrences.length < 2) continue;
    const byScope = new Map<string, ContradictionFinding["occurrences"]>();
    for (const occ of occurrences) {
      const scopeKey = `${occ.year ?? "unspecified"}|${occ.unit}`;
      const list = byScope.get(scopeKey) ?? [];
      list.push(occ);
      byScope.set(scopeKey, list);
    }

    let foundDirect = false;
    for (const [scopeKey, group] of byScope.entries()) {
      const distinctValues = new Set(group.map((g) => g.value));
      if (distinctValues.size > 1) {
        foundDirect = true;
        findings.push({
          metric,
          kind: "direct_conflict",
          occurrences: group,
          summary: `Direct conflict on '${metric}' (${scopeKey}): values [${Array.from(distinctValues).join(", ")}] across pages [${group.map((g) => g.page ?? "?").join(", ")}]`,
        });
      }
    }

    if (!foundDirect) {
      const distinctYears = new Set(occurrences.map((o) => o.year).filter(Boolean));
      const distinctValues = new Set(occurrences.map((o) => o.value));
      if (distinctYears.size > 1 && distinctValues.size > 1) {
        findings.push({
          metric,
          kind: "scope_difference",
          occurrences,
          summary: `Scope difference on '${metric}' across years [${Array.from(distinctYears).join(", ")}] (not a direct contradiction)`,
        });
      }
    }
  }
  return findings;
}
