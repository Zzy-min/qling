import type { MCPToolDefinition } from "./types.js";

export interface ToolCatalogStub {
  fullName: string;
  serverName: string;
  name: string;
  summary: string;
}

export interface ToolCatalogMatch {
  fullName: string;
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  score: number;
}

function terms(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .flatMap((token) => token.split(/[_-]+/))
    .filter((token) => token.length > 1);
}

interface IndexedToolDoc {
  tool: MCPToolDefinition;
  tf: Map<string, number>;
  termCount: number;
  lowerName: string;
}

export class ToolCatalog {
  private tools: MCPToolDefinition[] = [];
  private byFullName = new Map<string, MCPToolDefinition>();
  private docs: IndexedToolDoc[] = [];
  private avgLength = 1;
  private documentFrequency = new Map<string, number>();

  replace(tools: MCPToolDefinition[]): void {
    this.tools = [...tools];
    this.byFullName.clear();
    this.documentFrequency.clear();
    let totalTerms = 0;

    this.docs = this.tools.map((tool) => {
      const fullName = `mcp__${tool.serverName}__${tool.name}`;
      this.byFullName.set(fullName, tool);
      this.byFullName.set(`${tool.serverName}__${tool.name}`, tool);

      const docTerms = terms(
        `${tool.serverName} ${tool.name} ${tool.description} ${JSON.stringify(tool.inputSchema)}`
      );
      const tf = new Map<string, number>();
      for (const term of docTerms) {
        tf.set(term, (tf.get(term) ?? 0) + 1);
      }
      for (const term of tf.keys()) {
        this.documentFrequency.set(term, (this.documentFrequency.get(term) ?? 0) + 1);
      }
      totalTerms += docTerms.length;
      return {
        tool,
        tf,
        termCount: docTerms.length,
        lowerName: tool.name.toLowerCase(),
      };
    });

    const docCount = Math.max(1, this.docs.length);
    this.avgLength = totalTerms / docCount || 1;
  }

  size(): number {
    return this.tools.length;
  }

  listCompactStubs(maxSummaryChars = 120): ToolCatalogStub[] {
    const cap = Math.max(16, Math.floor(maxSummaryChars));
    return this.tools
      .map((tool) => {
        const clean = tool.description.replace(/\s+/g, " ").trim();
        const summary = clean.length > cap ? `${clean.slice(0, cap - 1)}…` : clean;
        return {
          fullName: `mcp__${tool.serverName}__${tool.name}`,
          serverName: tool.serverName,
          name: tool.name,
          summary,
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  get(fullName: string): MCPToolDefinition | undefined {
    const direct = this.byFullName.get(fullName);
    if (direct) return direct;
    const normalized = fullName.replace(/^mcp__/, "");
    return this.byFullName.get(normalized);
  }

  search(query: string, limit = 5): ToolCatalogMatch[] {
    const queryTerms = terms(query);
    if (queryTerms.length === 0) return [];
    const queryLower = query.toLowerCase();
    const docCount = Math.max(1, this.docs.length);
    const avgLength = this.avgLength;
    const k1 = 1.2;
    const b = 0.75;
    const scored: Array<{ doc: IndexedToolDoc; score: number }> = [];
    for (let i = 0; i < this.docs.length; i++) {
      const doc = this.docs[i];
      let score = 0;
      for (let t = 0; t < queryTerms.length; t++) {
        const term = queryTerms[t];
        const tf = doc.tf.get(term) ?? 0;
        if (tf === 0) continue;
        const df = this.documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.termCount / avgLength))));
      }
      const exactName = doc.lowerName.includes(queryLower) ? 2 : 0;
      const total = score + exactName;
      if (total > 0) scored.push({ doc, score: total });
    }
    return scored
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.doc.tool.serverName.localeCompare(b.doc.tool.serverName) ||
          a.doc.tool.name.localeCompare(b.doc.tool.name)
      )
      .slice(0, Math.max(1, Math.min(20, Math.floor(limit))))
      .map(({ doc, score }) => ({
        fullName: `mcp__${doc.tool.serverName}__${doc.tool.name}`,
        serverName: doc.tool.serverName,
        name: doc.tool.name,
        description: doc.tool.description,
        inputSchema: doc.tool.inputSchema,
        score,
      }));
  }
}
