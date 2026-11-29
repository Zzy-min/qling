// ============================================================
// Qling 9.0 Track B — Structure-Aware Chunking, Hierarchical Index,
// Global Document Map & Hybrid Retrieval (BM25 + Exact Numeric/Term Boost)
// ============================================================

import type {
  DocumentAST,
  DocumentChunk,
  DocumentNode,
  DocumentNodeType,
  GlobalDocumentMap,
  HybridSearchHit,
} from "./types.js";

function estimateTokens(text: string): number {
  let tokens = 0;
  for (const ch of text) {
    tokens += ch >= "\u4e00" && ch <= "\u9fff" ? 1.5 : 0.25;
  }
  return Math.ceil(tokens);
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.match(/[a-z0-9_.-]+|[\u4e00-\u9fff]{1,2}/g) ?? [];
  // Also include individual CJK characters for high recall on Chinese queries
  const chars = lower.match(/[\u4e00-\u9fff]/g) ?? [];
  return [...words, ...chars];
}

export interface ChunkingOptions {
  maxTokensPerChunk?: number;
}

/**
 * Structure-aware chunking: respects heading/section boundaries and never splits tables mid-row.
 */
export function buildStructureAwareChunks(
  ast: DocumentAST,
  options: ChunkingOptions = {}
): DocumentChunk[] {
  const maxTokens = Math.max(120, options.maxTokensPerChunk ?? 450);
  const chunks: DocumentChunk[] = [];
  let bucket: DocumentNode[] = [];
  let bucketTokens = 0;
  let currentSectionKey = "";

  const flush = () => {
    if (bucket.length === 0) return;
    const text = bucket.map((n) => n.text).join("\n").trim();
    if (!text) {
      bucket = [];
      bucketTokens = 0;
      return;
    }
    const pages = bucket.map((n) => n.page).filter((p): p is number => typeof p === "number");
    const sectionPath = bucket.find((n) => n.sectionPath.length > 0)?.sectionPath ?? [];
    chunks.push({
      chunkId: `chk_${chunks.length + 1}`,
      sourceFile: ast.sourceFile,
      fileHash: ast.fileHash,
      chapter: sectionPath[0] ?? "(root)",
      sectionPath: [...sectionPath],
      pageStart: pages.length > 0 ? Math.min(...pages) : null,
      pageEnd: pages.length > 0 ? Math.max(...pages) : null,
      nodeIds: bucket.map((n) => n.nodeId),
      nodeTypes: Array.from(new Set(bucket.map((n) => n.type))),
      text,
      tokenEstimate: estimateTokens(text),
    });
    bucket = [];
    bucketTokens = 0;
  };

  for (const node of ast.nodes) {
    if (node.type === "page_break") continue;
    const nodeTokens = estimateTokens(node.text);
    const secKey = node.sectionPath.join(" > ");

    // New heading or section change starts a clean structural chunk
    if (node.type === "heading" || (secKey !== currentSectionKey && bucket.length > 0)) {
      flush();
      currentSectionKey = secKey;
    }

    // Tables stay atomic in their own chunk if adding them would overflow
    if (node.type === "table" && bucket.length > 0 && bucketTokens + nodeTokens > maxTokens) {
      flush();
    }

    if (bucket.length > 0 && bucketTokens + nodeTokens > maxTokens) {
      flush();
    }

    bucket.push(node);
    bucketTokens += nodeTokens;
    currentSectionKey = secKey;

    if (node.type === "table" && bucketTokens >= maxTokens) {
      flush();
    }
  }
  flush();
  return chunks;
}

export function buildGlobalDocumentMap(ast: DocumentAST, chunks: DocumentChunk[]): GlobalDocumentMap {
  const chapterMap = new Map<string, { title: string; pageStart: number | null; chunkCount: number; tableCount: number }>();
  for (const chunk of chunks) {
    const title = chunk.chapter;
    const entry = chapterMap.get(title) ?? {
      title,
      pageStart: chunk.pageStart,
      chunkCount: 0,
      tableCount: 0,
    };
    entry.chunkCount++;
    if (chunk.nodeTypes.includes("table")) entry.tableCount++;
    if (entry.pageStart === null && chunk.pageStart !== null) entry.pageStart = chunk.pageStart;
    chapterMap.set(title, entry);
  }
  return {
    sourceFile: ast.sourceFile,
    fileHash: ast.fileHash,
    documentKind: ast.documentKind,
    pageCount: ast.pageCount,
    chapters: Array.from(chapterMap.values()),
    tableCount: ast.diagnostics.tableCount,
    imageCount: ast.diagnostics.imageCount,
    scannedPages: [...ast.diagnostics.scannedPages],
    totalChunks: chunks.length,
  };
}

export interface HybridSearchOptions {
  topK?: number;
  pageRange?: [number, number];
  sectionPrefix?: string;
  nodeTypes?: DocumentNodeType[];
}

export class HierarchicalDocumentIndex {
  public readonly ast: DocumentAST;
  public readonly chunks: DocumentChunk[];
  public readonly map: GlobalDocumentMap;
  private readonly chunkTokens: string[][];
  private readonly df = new Map<string, number>();
  private readonly avgLen: number;

  constructor(ast: DocumentAST, options: ChunkingOptions = {}) {
    this.ast = ast;
    this.chunks = buildStructureAwareChunks(ast, options);
    this.map = buildGlobalDocumentMap(ast, this.chunks);
    this.chunkTokens = this.chunks.map((c) => tokenize(`${c.sectionPath.join(" ")} ${c.text}`));

    let totalLen = 0;
    for (const tokens of this.chunkTokens) {
      totalLen += tokens.length;
      for (const term of new Set(tokens)) {
        this.df.set(term, (this.df.get(term) ?? 0) + 1);
      }
    }
    this.avgLen = totalLen / Math.max(1, this.chunks.length);
  }

  hybridSearch(query: string, options: HybridSearchOptions = {}): HybridSearchHit[] {
    const topK = Math.max(1, options.topK ?? 5);
    const qTokens = tokenize(query);
    if (qTokens.length === 0) return [];
    const exactNumbers = query.match(/\d+(?:\.\d+)?%?/g) ?? [];
    const normalizedQuery = query.trim().toLowerCase();

    const k1 = 1.2;
    const b = 0.75;
    const N = this.chunks.length;
    const hits: HybridSearchHit[] = [];

    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (options.pageRange) {
        const [minP, maxP] = options.pageRange;
        if (chunk.pageStart === null || chunk.pageEnd === null || chunk.pageEnd < minP || chunk.pageStart > maxP) {
          continue;
        }
      }
      if (options.sectionPrefix) {
        const pathStr = chunk.sectionPath.join(" > ").toLowerCase();
        if (!pathStr.includes(options.sectionPrefix.toLowerCase())) continue;
      }
      if (options.nodeTypes && options.nodeTypes.length > 0) {
        if (!options.nodeTypes.some((t) => chunk.nodeTypes.includes(t))) continue;
      }

      const tokens = this.chunkTokens[i];
      const freq = new Map<string, number>();
      for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);

      let bm25 = 0;
      for (const qt of qTokens) {
        const tf = freq.get(qt) ?? 0;
        if (tf === 0) continue;
        const df = this.df.get(qt) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * tokens.length) / Math.max(1, this.avgLen))));
      }

      let exactBoost = 0;
      const lowerText = chunk.text.toLowerCase();
      if (normalizedQuery.length >= 3 && lowerText.includes(normalizedQuery)) {
        exactBoost += 6;
      }
      for (const num of exactNumbers) {
        if (lowerText.includes(num.toLowerCase())) exactBoost += 3;
      }
      if (chunk.sectionPath.some((s) => s.toLowerCase().includes(normalizedQuery))) {
        exactBoost += 4;
      }

      const totalScore = bm25 + exactBoost;
      if (totalScore <= 0) continue;

      const chunkNodes = chunk.nodeIds
        .map((id) => this.ast.nodes.find((n) => n.nodeId === id))
        .filter((n): n is DocumentNode => Boolean(n));
      let primaryNode = chunkNodes[0];
      let bestNodeScore = -1;
      for (const candidate of chunkNodes) {
        const lowerCand = candidate.text.toLowerCase();
        let nodeScore = 0;
        if (normalizedQuery.length >= 3 && lowerCand.includes(normalizedQuery)) nodeScore += 10;
        for (const num of exactNumbers) {
          if (lowerCand.includes(num.toLowerCase())) nodeScore += 4;
        }
        const candSet = new Set(tokenize(candidate.text));
        for (const qt of qTokens) {
          if (candSet.has(qt)) nodeScore += 1;
        }
        if (nodeScore > bestNodeScore) {
          bestNodeScore = nodeScore;
          primaryNode = candidate;
        }
      }
      const primaryNodeId = primaryNode?.nodeId ?? chunk.nodeIds[0] ?? chunk.chunkId;
      hits.push({
        chunk,
        score: Number(totalScore.toFixed(4)),
        bm25Score: Number(bm25.toFixed(4)),
        exactBoost,
        citation: {
          sourceFile: chunk.sourceFile,
          fileHash: chunk.fileHash,
          page: primaryNode?.page ?? chunk.pageStart,
          sectionPath: [...chunk.sectionPath],
          nodeId: primaryNodeId,
          quote: (primaryNode?.text ?? chunk.text).slice(0, 240),
        },
      });
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}
