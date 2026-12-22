// ============================================================
// 轻灵 - Memory 系统 v3（WAL + 投影 Worker + LLM Dream）
// 三层架构：Scratchpad（会话）→ Conversation（对话）→ Persisted（持久化）
// ============================================================

import * as fs from "fs/promises";
import * as path from "path";
import type { PersistedEntry } from "./types.js";
import { WriteAheadLog } from "./memory/wal.js";
import type { WALEntry } from "./types.js";
import { ProjectionWorker } from "./memory/projection-worker.js";
import { MemoryCompactor } from "./memory/compactor.js";
import { CognitiveIndex } from "./memory/cognitive-index.js";
import { EmbeddingClient } from "./memory/embedding.js";
import * as crypto from "crypto";
import { parseMemoryOperations } from "./memory/operations.js";
import { atomicWriteJson } from "./persistence/atomic-json.js";
import {
  MemoryCardIndex,
  inferMemorySensitivity,
  type MemoryCard,
  type MemoryCardKind,
  type MemoryCardScope,
  type MemorySearchHit,
} from "./memory/memory-card-index.js";

const DEFAULT_CONFIG = {
  enabled: true,
  turnThreshold: 24,
  transcriptWindow: 4,
  semanticEnabled: false,
};

/**
 * 规范化 memory.json：PowerShell ConvertTo-Json 在仅 1 条时会写成对象而非数组，
 * 导致 runtime 里 this.entries.map is not a function。
 */
export function normalizeMemoryEntries(raw: unknown): PersistedEntry[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw.filter(
      (e): e is PersistedEntry =>
        !!e &&
        typeof e === "object" &&
        typeof (e as PersistedEntry).content === "string"
    );
  }
  if (typeof raw === "object" && typeof (raw as PersistedEntry).content === "string") {
    return [raw as PersistedEntry];
  }
  return [];
}

function isPersistedEntry(value: unknown): value is PersistedEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<PersistedEntry>;
  return typeof entry.id === "string"
    && typeof entry.content === "string"
    && typeof entry.source === "string"
    && typeof entry.createdAt === "number"
    && typeof entry.importance === "number";
}

async function readEntryArray(filePath: string): Promise<{ entries: PersistedEntry[]; mtimeMs: number } | null> {
  try {
    const [raw, stat] = await Promise.all([fs.readFile(filePath, "utf8"), fs.stat(filePath)]);
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || !parsed.every(isPersistedEntry)) {
      throw new Error(`invalid persisted memory array: ${filePath}`);
    }
    return { entries: parsed, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function migrateMisplacedWorkspaceCheckpoint(memoryDir: string): Promise<boolean> {
  const canonicalPath = path.join(memoryDir, "memory.json");
  const misplacedPath = path.join(memoryDir, "wal", "memory.json");
  const markerPath = path.join(memoryDir, "wal", "checkpoint-migration-v1.json");
  const misplaced = await readEntryArray(misplacedPath);
  if (!misplaced) return false;
  const canonical = await readEntryArray(canonicalPath);
  if (canonical) {
    try {
      const marker = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
        version?: number;
        sourceMtimeMs?: number;
      };
      if (marker.version === 1 && marker.sourceMtimeMs === misplaced.mtimeMs) return false;
    } catch {
      // Missing or invalid marker: rerun the deterministic merge.
    }
  }

  const ordered = canonical && canonical.mtimeMs >= misplaced.mtimeMs
    ? [misplaced, canonical]
    : [canonical, misplaced].filter((value): value is NonNullable<typeof value> => Boolean(value));
  const merged = new Map<string, PersistedEntry>();
  for (const source of ordered) {
    for (const entry of source.entries) merged.set(entry.id, entry);
  }

  await atomicWriteJson(canonicalPath, Array.from(merged.values()), { backup: true });
  try {
    await fs.copyFile(misplacedPath, `${misplacedPath}.migrated-v1.bak`, 1);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw error;
  }
  await atomicWriteJson(markerPath, {
    version: 1,
    migratedAt: new Date().toISOString(),
    source: misplacedPath,
    sourceMtimeMs: misplaced.mtimeMs,
    target: canonicalPath,
    entries: merged.size,
  });
  return true;
}

// --- MMR 多样性重排（PersistedMemory 检索，避免近重复记忆占满 top-k）---

/** 用户纠错标记（来源或内容约定，仓库统一口径）。 */
function isCorrectionEntry(entry: Pick<PersistedEntry, "source" | "content">): boolean {
  return entry.source === "user-correction"
    || entry.content.includes("[用户纠错")
    || entry.content.includes("必须遵守");
}

/** 解析 QLING_MEMORY_MMR_LAMBDA：0–1；缺省或非法回退 0.7；1 表示关闭 MMR。 */
function resolveMmrLambda(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0.7;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) return 0.7;
  return value;
}

/**
 * 相似度分词：拉丁字符按 [^\p{L}\p{N}_] 切词并小写；
 * CJK（汉字）追加字符 bigram，避免中文整句被当成单个 token 而失效。
 */
function similarityTokens(value: string): Set<string> {
  const normalized = value.toLowerCase();
  const tokens = new Set(
    normalized.split(/[^\p{L}\p{N}_]+/u).filter((token) => token.length > 0)
  );
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length < 2) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index + 2 <= run.length; index++) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function jaccardSimilarityTokens(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  if (a.size <= b.size) {
    for (const token of a) if (b.has(token)) intersection++;
  } else {
    for (const token of b) if (a.has(token)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

interface ScoredMemoryEntry {
  entry: PersistedEntry;
  score: number;
}

/**
 * 最大边际相关（MMR）重排：先保底选出纠错记忆，再对剩余名额做多样性选择。
 * lambda>=1、n<=1 或 limit<=0 时不做重排，直接按原顺序截断。
 */
function mmrRerank(
  scored: ScoredMemoryEntry[],
  limit: number,
  lambda: number
): ScoredMemoryEntry[] {
  if (limit <= 0) return [];
  if (scored.length <= 1 || lambda >= 1) return scored.slice(0, limit);
  const selected: ScoredMemoryEntry[] = [];
  const selectedTokens: Set<string>[] = [];
  const remaining: ScoredMemoryEntry[] = [];
  const remainingTokens: Set<string>[] = [];
  for (const candidate of scored) {
    if (selected.length < limit && isCorrectionEntry(candidate.entry)) {
      selected.push(candidate);
      selectedTokens.push(similarityTokens(candidate.entry.content));
    } else {
      remaining.push(candidate);
      remainingTokens.push(similarityTokens(candidate.entry.content));
    }
  }
  const remCount = remaining.length;
  const maxSim = new Float64Array(remCount);
  const chosenFlags = new Uint8Array(remCount);
  // Seed maxSim with any pre-selected correction entries.
  for (let i = 0; i < remCount; i++) {
    for (let s = 0; s < selectedTokens.length; s++) {
      const sim = jaccardSimilarityTokens(remainingTokens[i], selectedTokens[s]);
      if (sim > maxSim[i]) maxSim[i] = sim;
    }
  }
  while (selected.length < limit && selected.length < scored.length) {
    let bestIndex = -1;
    let bestMmr = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < remCount; index++) {
      if (chosenFlags[index]) continue;
      const mmr = lambda * remaining[index].score - (1 - lambda) * maxSim[index];
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    chosenFlags[bestIndex] = 1;
    const chosenTokens = remainingTokens[bestIndex];
    selected.push(remaining[bestIndex]);
    if (selected.length < limit) {
      for (let index = 0; index < remCount; index++) {
        if (chosenFlags[index]) continue;
        const sim = jaccardSimilarityTokens(remainingTokens[index], chosenTokens);
        if (sim > maxSim[index]) maxSim[index] = sim;
      }
    }
  }
  return selected;
}

// --- PersistedMemory（长期存储，WAL 模式可选）---

export class PersistedMemory {
  entries: PersistedEntry[] = [];
  private memoryDir: string;
  private wal: WriteAheadLog | null = null;
  private projectionWorker: ProjectionWorker | null = null;
  private readOnlyReason: string | null = null;
  private mutationVersion = 0;

  // v0.5 认知引擎
  private cognitiveIndex: CognitiveIndex | null = null;
  private embeddingClient: EmbeddingClient | null = null;

  constructor(memoryDir: string) {
    this.memoryDir = memoryDir;
  }

  getMutationVersion(): number {
    return this.mutationVersion;
  }

  setWAL(
    wal: WriteAheadLog,
    options: { intervalMs?: number; maxPendingEntries?: number } = {}
  ): void {
    this.wal = wal;
    this.projectionWorker = new ProjectionWorker(wal, {
      applyEntry: (entry) => this.applyWALEntry(entry),
      applyEntries: (entries) => this.applyWALEntries(entries),
      getEntries: () => this.entries,
      onCheckpoint: async (entries) => this.syncCognitiveIndex(entries),
    }, {
      intervalMs: options.intervalMs,
      maxPendingEntries: options.maxPendingEntries,
    });
  }

  setCognitiveIndex(index: CognitiveIndex, client: EmbeddingClient): void {
    this.cognitiveIndex = index;
    this.embeddingClient = client;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.memoryDir, { recursive: true });
    await this.loadFromDisk();
    if (this.cognitiveIndex) {
      await this.cognitiveIndex.init();
    }
  }

  add(content: string, source: string, importance: number = 0.5): PersistedEntry {
    const entry: PersistedEntry = {
      id: "mem_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      content,
      source,
      createdAt: Date.now(),
      importance,
    };
    // Binary-search insert maintaining descending importance (after equal values to preserve insertion order).
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid].importance >= entry.importance) lo = mid + 1;
      else hi = mid;
    }
    this.entries.splice(lo, 0, entry);
    this.mutationVersion++;
    return { ...entry };
  }

  remove(id: string): boolean {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    this.entries.splice(idx, 1);
    // 主存储删除后必须同步删除派生投影，避免语义检索召回已遗忘事实。
    this.cognitiveIndex?.removeVector(id);
    this.mutationVersion++;
    return true;
  }

  update(id: string, updates: Partial<Pick<PersistedEntry, "content" | "importance">>): boolean {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return false;
    if (updates.content !== undefined && updates.content !== entry.content) {
      // 旧向量不再代表当前事实；删除投影，避免纠错后仍按旧内容召回。
      this.cognitiveIndex?.removeVector(id);
    }
    if (updates.content !== undefined) entry.content = updates.content;
    if (updates.importance !== undefined) entry.importance = updates.importance;
    this.entries.sort((a, b) => b.importance - a.importance);
    this.mutationVersion++;
    return true;
  }

  applyWALEntries(entries: WALEntry[]): void {
    if (entries.length === 0) return;
    const byId = new Map<string, PersistedEntry>();
    for (const existing of this.entries) byId.set(existing.id, existing);

    for (const entry of entries) {
      switch (entry.op) {
        case "add": {
          const data = entry.data as PersistedEntry;
          if (!byId.has(data.id)) {
            byId.set(data.id, data);
          }
          break;
        }
        case "remove": {
          const data = entry.data as { id: string };
          byId.delete(data.id);
          this.cognitiveIndex?.removeVector(data.id);
          break;
        }
        case "update": {
          const data = entry.data as PersistedEntry;
          const existing = byId.get(data.id);
          if (existing) {
            if (data.content !== undefined) existing.content = data.content;
            if (data.importance !== undefined) existing.importance = data.importance;
          }
          break;
        }
        case "compact": {
          const data = entry.data as PersistedEntry[];
          byId.clear();
          for (const item of data) byId.set(item.id, item);
          break;
        }
      }
    }

    this.entries = [...byId.values()].sort((a, b) => b.importance - a.importance);
    this.mutationVersion++;
  }

  applyWALEntry(entry: WALEntry): void {
    switch (entry.op) {
      case "add": {
        const data = entry.data as PersistedEntry;
        if (!this.entries.some((e) => e.id === data.id)) {
          this.entries.push(data);
          this.entries.sort((a, b) => b.importance - a.importance);
        }
        break;
      }
      case "remove": {
        const data = entry.data as { id: string };
        this.entries = this.entries.filter((e) => e.id !== data.id);
        this.cognitiveIndex?.removeVector(data.id);
        break;
      }
      case "update": {
        const data = entry.data as PersistedEntry;
        const existing = this.entries.find((e) => e.id === data.id);
        if (existing) {
          if (data.content !== undefined) existing.content = data.content;
          if (data.importance !== undefined) existing.importance = data.importance;
        }
        break;
      }
      case "compact": {
        const data = entry.data as PersistedEntry[];
        this.entries = data;
        break;
      }
    }
    this.mutationVersion++;
  }

  async getRelevant(query: string, limit: number = 5): Promise<PersistedEntry[]> {
    const now = Date.now();
    // Hoist query normalization, keywords, and CJK n-grams outside the entry loop.
    const q = query.toLowerCase().trim();
    const keywords = q
      ? q.split(/[\s,，、;；]+/).filter((k) => k.length >= 2)
      : [];
    const cjkGrams: string[] = [];
    if (q && /[\u4e00-\u9fff]/.test(q)) {
      const maxLen = Math.min(q.length, 24);
      for (let n = 2; n <= 4; n++) {
        for (let i = 0; i + n <= maxLen; i++) {
          cjkGrams.push(q.slice(i, i + n));
        }
      }
    }

    // 1. 关键词检索（支持中文：无空格时按整句/子串匹配；用户纠错加权）
    const keywordResults: Array<{
      entry: PersistedEntry;
      score: number;
      matches: number;
      isCorrection: boolean;
      source: "keyword";
    }> = [];
    for (const e of this.entries) {
      let score = e.importance;
      // 用户纠错几乎不衰减，避免「记不住还犯错」
      const isCorrection = isCorrectionEntry(e);
      const ageHours = (now - e.createdAt) / (1000 * 60 * 60);
      score *= isCorrection ? Math.pow(0.98, ageHours / 24) : Math.pow(0.9, ageHours / 24);
      if (isCorrection) score += 0.5;

      const content = e.content.toLowerCase();
      let matches = 0;
      for (let i = 0; i < keywords.length; i++) {
        if (content.includes(keywords[i])) matches++;
      }
      // 中文无空格：query 本身作为关键词；另取 2–4 字滑动窗
      if (q && content.includes(q)) matches += 3;
      for (let i = 0; i < cjkGrams.length; i++) {
        if (content.includes(cjkGrams[i])) matches += 0.35;
      }
      if (matches > 0 || isCorrection) {
        score += matches * 0.15;
        keywordResults.push({ entry: e, score, matches, isCorrection, source: "keyword" });
      }
    }

    // 2. 向量检索 (v0.3+)
    let semanticResults: { entry: PersistedEntry, score: number, source: "vector" }[] = [];
    if (this.cognitiveIndex && this.embeddingClient && query.trim()) {
      try {
        const queryVector = await this.embeddingClient.getEmbedding(query);
        const searchHits = this.cognitiveIndex.searchVector(queryVector, limit * 2);
        // 以主存储为权威：已删除的 id 不再返回，内容以当前 entry 为准。
        const liveEntries = new Map(this.entries.map((entry) => [entry.id, entry]));
        semanticResults = searchHits
          .filter((hit) => liveEntries.has(hit.entry.id))
          .map((hit) => ({
            entry: liveEntries.get(hit.entry.id)!,
            score: hit.score * 0.8,
            source: "vector" as const
          }));
      } catch (err: any) {
        // 专项修复：处理 404 (Endpoint 不支持)
        if (err.message.includes("404")) {
           if (!(this as any)._warned404) {
             // 一次性提示：TUI 活跃时由 console-guard 静默，避免打穿输入框
             console.warn(
               `[Memory] ⚠️ 当前提供商不支持 Embedding 接口 (404)，已降级为纯关键词检索模式。`
             );
             (this as any)._warned404 = true;
             this.embeddingClient = null;
           }
        } else {
           console.error(`[PersistedMemory] Vector search failed: ${err.message}`);
        }
      }
    }

    // 3. 经验检索 (v0.5 M1)
    const practices = this.cognitiveIndex?.getRelatedPractices(query) || [];
    const practiceResults = practices.map(p => ({
      id: p.id,
      content: `[最佳实践] 任务模式: ${p.task_pattern} | 成功路径: ${JSON.parse(p.action_json).join(" -> ")}`,
      source: "practice",
      importance: p.confidence,
      createdAt: p.created_at
    }));

    // 4. 混合排序 (Hybrid Rerank)
    const merged = new Map<string, { entry: any, score: number }>();
    keywordResults.forEach(r => merged.set(r.entry.id, r));
    semanticResults.forEach(r => {
      const existing = merged.get(r.entry.id);
      if (existing) existing.score += r.score;
      else merged.set(r.entry.id, r);
    });

    practiceResults.forEach(p => {
       merged.set(p.id, { entry: p, score: 2.0 });
    });

    const ranked = Array.from(merged.values()).sort((a, b) => b.score - a.score);
    const lambda = resolveMmrLambda(process.env.QLING_MEMORY_MMR_LAMBDA);
    // 取 limit*3 候选做 MMR，再截取 limit（lambda=1 时等价于改动前的纯相关度排序）。
    const candidates = ranked.slice(0, limit * 3);
    return mmrRerank(candidates, limit, lambda).map((s) => s.entry);
  }

  async syncCognitiveIndex(entries: PersistedEntry[]): Promise<void> {
    if (!this.cognitiveIndex || !this.embeddingClient) return;
    const batchSize = 10;
    const entriesToIndex = entries.slice(-batchSize);
    try {
      const vectors = await this.embeddingClient.getEmbeddings(entriesToIndex.map(e => e.content));
      for (let i = 0; i < entriesToIndex.length; i++) {
        this.cognitiveIndex.upsertVector(entriesToIndex[i], vectors[i]);
      }
    } catch (err: any) {
      const msg = err.message || String(err);
      if (msg.includes("404")) {
        if (!(this as any)._semanticWarned404) {
          console.warn(
            `[Memory] ⚠️ 当前提供商不支持 Embedding 接口 (404)，已禁用语义索引（降级为关键词+实践检索）。可配置支持 embeddings 的 provider，或 QLING_MEMORY_SEMANTIC_ENDPOINT / _MODEL。`
          );
          (this as any)._semanticWarned404 = true;
          this.embeddingClient = null;
        }
      } else if (process.env.QLING_MEMORY_DEBUG === "1") {
        console.error(`[PersistedMemory] Async cognitive indexing failed: ${msg}`);
      }
    }
  }

  /** 建立知识关联 */
  link(source: any, relation: string, target: any): void {
    this.cognitiveIndex?.link(source, relation, target);
  }

  linkSessionToEntities(sessionId: string, summary: string, files: string[], tasks: string[]): void {
    this.cognitiveIndex?.linkSessionToEntities(sessionId, summary, files, tasks);
  }

  /** 记录最佳实践 */
  addPractice(pattern: string, commands: string[], files: string[], confidence: number = 1.0): void {
    this.cognitiveIndex?.addPractice({
      id: "prac_" + Date.now(),
      task_pattern: pattern,
      successful_commands: commands,
      files_involved: files,
      confidence,
    });
  }

  formatForPrompt(limit: number = 10): string {
    if (this.entries.length === 0) return "";
    const relevant = this.getRelevantSync("", limit);
    if (relevant.length === 0) return "";
    return relevant
      .map((e) => "[" + e.source + "] " + e.content)
      .join("\n");
  }

  private getRelevantSync(query: string, limit: number = 5): PersistedEntry[] {
    const now = Date.now();
    const keywords = query.toLowerCase().split(/\s+/);
    const scored = this.entries.map((e) => {
      let score = e.importance;
      const ageHours = (now - e.createdAt) / (1000 * 60 * 60);
      score *= Math.pow(0.9, ageHours / 24);
      const content = e.content.toLowerCase();
      let matches = 0;
      for (let i = 0; i < keywords.length; i++) {
        if (content.includes(keywords[i])) matches++;
      }
      score += matches * 0.1;
      return { entry: e, score };
    });
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.entry);
  }

  async saveToDisk(): Promise<void> {
    if (this.readOnlyReason) {
      throw new Error(`memory store is in read-only degraded mode: ${this.readOnlyReason}`);
    }
    // 始终以数组落盘，避免单元素被外部工具写成对象
    this.entries = normalizeMemoryEntries(this.entries);
    if (this.wal) {
      await this.wal.append("compact", this.entries);
    } else {
      const file = path.join(this.memoryDir, "memory.json");
      await atomicWriteJson(file, this.entries, { backup: true });
    }
  }

  async loadFromDisk(): Promise<void> {
    const file = path.join(this.memoryDir, "memory.json");
    try {
      const data = await fs.readFile(file, "utf-8");
      const parsed = JSON.parse(data) as unknown;
      const normalized = normalizeMemoryEntries(parsed);
      if (parsed != null && normalized.length === 0 && !(Array.isArray(parsed) && parsed.length === 0)) {
        throw new Error("memory.json does not contain a valid entry array");
      }
      this.entries = normalized;
      this.readOnlyReason = null;
      this.mutationVersion++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.entries = [];
        this.readOnlyReason = null;
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      try {
        const backupData = await fs.readFile(`${file}.bak`, "utf8");
        const parsedBackup = JSON.parse(backupData) as unknown;
        const backupEntries = normalizeMemoryEntries(parsedBackup);
        if (backupEntries.length === 0 && !(Array.isArray(parsedBackup) && parsedBackup.length === 0)) {
          throw new Error("backup does not contain a valid entry array");
        }
        this.entries = backupEntries;
        this.readOnlyReason = `canonical file unreadable; loaded backup (${reason})`;
      } catch {
        this.entries = [];
        this.readOnlyReason = `canonical file unreadable and no valid backup exists (${reason})`;
      }
      console.error(`[Memory] ${this.readOnlyReason}`);
    }
  }

  getPersistenceStatus(): { readOnly: boolean; reason?: string } {
    return this.readOnlyReason
      ? { readOnly: true, reason: this.readOnlyReason }
      : { readOnly: false };
  }

  merge(entries: PersistedEntry[]): void {
    const existing = new Map(this.entries.map((e) => [e.id, e]));
    for (const entry of entries) {
      existing.set(entry.id, entry);
    }
    this.entries = Array.from(existing.values());
    this.entries.sort((a, b) => b.importance - a.importance);
  }

  getAll(): PersistedEntry[] {
    return [...this.entries];
  }

  compact(maxEntries: number = 1000): void {
    const compactor = new MemoryCompactor({ maxEntries });
    const result = compactor.compactWithEntries(this.entries);
    this.entries = result.entries;
  }

  startProjection(): void {
    this.projectionWorker?.start();
  }

  stopProjection(): void {
    this.projectionWorker?.stop();
  }

  async forceCheckpoint(): Promise<void> {
    await this.projectionWorker?.forceCheckpoint();
  }

  async rebuildSemanticIndex(): Promise<void> {
    if (!this.cognitiveIndex || !this.embeddingClient) return;
    this.cognitiveIndex.close();
    await this.cognitiveIndex.init();
    const batchSize = 10;
    for (let i = 0; i < this.entries.length; i += batchSize) {
      const batch = this.entries.slice(i, i + batchSize);
      try {
        const vectors = await this.embeddingClient.getEmbeddings(batch.map(e => e.content));
        for (let j = 0; j < batch.length; j++) {
          this.cognitiveIndex.upsertVector(batch[j], vectors[j]);
        }
      } catch (err: any) {
        console.error(`[PersistedMemory] rebuildSemanticIndex batch failed: ${err.message}`);
        break; // stop on failure
      }
    }
  }

  async shutdown(): Promise<void> {
    this.stopProjection();
    await this.forceCheckpoint();
    if (this.cognitiveIndex) {
      this.cognitiveIndex.close();
    }
  }

  getCognitiveIndex(): CognitiveIndex | null {
    return this.cognitiveIndex;
  }
}

// --- ScratchpadMemory（会话笔记，临时，Agent 自己写入读取）---

export class ScratchpadMemory {
  private notes: Map<string, string> = new Map();

  set(key: string, value: string): void {
    this.notes.set(key, value);
  }

  get(key: string): string | undefined {
    return this.notes.get(key);
  }

  has(key: string): boolean {
    return this.notes.has(key);
  }

  delete(key: string): void {
    this.notes.delete(key);
  }

  entries(): IterableIterator<[string, string]> {
    return this.notes.entries();
  }

  formatForPrompt(): string {
    if (this.notes.size === 0) return "";
    const lines = Array.from(this.notes.entries()).map(([k, v]) => "- " + k + ": " + v);
    return "[会话笔记]\n" + lines.join("\n");
  }

  clear(): void {
    this.notes.clear();
  }
}

// --- ConversationMemory（对话级记忆，当前会话）---

interface ConversationTurn {
  role: string;
  content: string;
  timestamp: number;
}

export class ConversationMemory {
  private turns: ConversationTurn[] = [];

  add(role: string, content: string): void {
    this.turns.push({ role, content, timestamp: Date.now() });
  }

  getRecent(count: number = 10): ConversationTurn[] {
    return this.turns.slice(-count);
  }

  getAll(): ConversationTurn[] {
    return [...this.turns];
  }

  count(): number {
    return this.turns.length;
  }

  clear(): void {
    this.turns = [];
  }

  extractKeyInfo(): string[] {
    const recent = this.turns.slice(-8);
    const lines: string[] = [];
    for (const t of recent) {
      const paths = t.content.match(/[/\.a-zA-Z0-9_-]+\.(ts|js|py|md|json|yml|yaml|sh)/g);
      if (paths) lines.push(...paths);
      const techs = t.content.match(/(?:使用|调用|通过)\s+(\S+)/g);
      if (techs) lines.push(...techs);
    }
    return Array.from(new Set(lines));
  }
}

// --- Unified MemoryStore（统一入口，组合三层）---

export class MemoryStore {
  private persisted: PersistedMemory; // Workspace persisted memory (for compatibility)
  private globalPersisted: PersistedMemory;
  private scratchpad: ScratchpadMemory;
  private conversation: ConversationMemory;
  private config: typeof DEFAULT_CONFIG;
  private workspaceMemoryDir: string;
  private globalMemoryDir: string;
  private cardIndex: MemoryCardIndex | null = null;

  constructor(memoryDir: string, config: Partial<typeof DEFAULT_CONFIG> & { workspaceDir?: string } = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    const workspaceDir = config.workspaceDir || process.cwd();
    const wsHash = crypto.createHash("sha256").update(path.resolve(workspaceDir)).digest("hex").slice(0, 16);

    // If memoryDir ends with "memory", assume it is the runtime root memory directory.
    const parentDir = memoryDir.endsWith("memory") ? memoryDir : path.join(path.dirname(memoryDir), "memory");
    this.globalMemoryDir = path.join(parentDir, "global");
    this.workspaceMemoryDir = path.join(parentDir, "workspace", wsHash);

    this.persisted = new PersistedMemory(this.workspaceMemoryDir);
    this.globalPersisted = new PersistedMemory(this.globalMemoryDir);
    this.scratchpad = new ScratchpadMemory();
    this.conversation = new ConversationMemory();
  }

  getMutationVersion(): number {
    return (
      this.persisted.getMutationVersion() +
      this.globalPersisted.getMutationVersion() +
      (this.cardIndex?.getMutationVersion() ?? 0)
    );
  }

  async init(options?: { lightReadOnly?: boolean }): Promise<void> {
    await migrateMisplacedWorkspaceCheckpoint(this.workspaceMemoryDir);
    await this.globalPersisted.init();
    await this.persisted.init();
    if (!options?.lightReadOnly && process.env.QLING_FEATURES_MEMORY_CARDS === "true") {
      this.cardIndex = new MemoryCardIndex({ memoryDir: this.workspaceMemoryDir });
      await this.cardIndex.init();
      const now = Date.now();
      const batch: Array<{ card: MemoryCard }> = [];
      for (const entry of this.persisted.getAll()) {
        batch.push({ card: this.toMemoryCard(entry, "workspace", now) });
      }
      for (const entry of this.globalPersisted.getAll()) {
        batch.push({ card: this.toMemoryCard(entry, "global", now) });
      }
      this.cardIndex.upsertMany(batch);
    }
  }

  setWAL(
    wal: WriteAheadLog,
    options: { intervalMs?: number; maxPendingEntries?: number } = {}
  ): void {
    this.persisted.setWAL(wal, options);
  }

  setCognitiveIndex(index: CognitiveIndex, client: EmbeddingClient): void {
    this.persisted.setCognitiveIndex(index, client);
  }

  startProjection(): void {
    this.persisted.startProjection();
  }

  stopProjection(): void {
    this.persisted.stopProjection();
  }

  async forceCheckpoint(): Promise<void> {
    await this.persisted.forceCheckpoint();
  }

  async shutdown(): Promise<void> {
    await this.globalPersisted.shutdown();
    await this.persisted.shutdown();
    this.cardIndex?.close();
    this.cardIndex = null;
  }

  async rebuildSemanticIndex(): Promise<void> {
    await this.persisted.rebuildSemanticIndex();
  }

  getCognitiveIndex(): CognitiveIndex | null {
    return this.persisted.getCognitiveIndex();
  }

  // --- Persisted（对外 API）---
  add(content: string, source: string, importance: number = 0.5, scope: "global" | "workspace" = "workspace"): void {
    if (scope === "global") {
      const entry = this.globalPersisted.add(content, source, importance);
      this.upsertMemoryCard(entry, "global");
    } else {
      const entry = this.persisted.add(content, source, importance);
      this.upsertMemoryCard(entry, "workspace");
    }
  }

  /**
   * 用户纠错：高优先级写入 global 记忆并立即落盘，避免会话结束丢失。
   */
  async rememberUserCorrection(content: string): Promise<string | null> {
    const text = String(content ?? "").trim();
    if (text.length < 4) return null;
    const fact = text.length > 800 ? text.slice(0, 800) + "…" : text;
    const payload = `[用户纠错·必须遵守] ${fact}`;
    // 去重：相同纠错不重复堆
    const existing = this.globalPersisted
      .getAll()
      .find((e) => e.source === "user-correction" && e.content.includes(fact.slice(0, 80)));
    if (existing) {
      this.globalPersisted.update(existing.id, { importance: 0.99, content: payload });
      const refreshed = this.globalPersisted.getAll().find((entry) => entry.id === existing.id);
      if (refreshed) this.upsertMemoryCard(refreshed, "global");
      await this.globalPersisted.saveToDisk();
      return existing.id;
    }
    const created = this.globalPersisted.add(payload, "user-correction", 0.99);
    this.upsertMemoryCard(created, "global");
    await this.globalPersisted.saveToDisk();
    return created.id;
  }

  remove(id: string, scope: "global" | "workspace" = "workspace"): boolean {
    this.cardIndex?.remove(this.cardId(scope, id));
    if (scope === "global") {
      return this.globalPersisted.remove(id);
    } else {
      return this.persisted.remove(id);
    }
  }

  update(id: string, updates: Partial<Pick<PersistedEntry, "content" | "importance">>, scope: "global" | "workspace" = "workspace"): boolean {
    const target = scope === "global" ? this.globalPersisted : this.persisted;
    const updated = target.update(id, updates);
    if (updated) {
      const entry = target.getAll().find((candidate) => candidate.id === id);
      if (entry) this.upsertMemoryCard(entry, scope);
    }
    return updated;
  }

  applyOperations(ops: unknown, scope: "global" | "workspace" = "workspace"): number {
    let changedCount = 0;
    for (const op of parseMemoryOperations(ops)) {
      switch (op.action) {
        case "ADD":
          if (op.fact) {
            this.add(op.fact, "dream-consolidation", 0.6, scope);
            changedCount += 1;
          }
          break;
        case "UPDATE":
          if (op.targetId && op.fact && this.update(op.targetId, { content: op.fact }, scope)) {
            changedCount += 1;
          }
          break;
        case "DELETE":
          if (op.targetId && this.remove(op.targetId, scope)) {
            changedCount += 1;
          }
          break;
      }
    }
    return changedCount;
  }

  async getRelevant(query: string, limit: number = 5): Promise<PersistedEntry[]> {
    if (this.cardIndex) {
      return this.cardIndex
        .search(query, { scopes: ["workspace", "global"], limit })
        .map((hit) => ({
          id: hit.card.id,
          content: hit.card.content,
          source: `memory-card:${hit.card.kind}:${hit.card.scope}`,
          createdAt: hit.card.createdAt,
          importance: hit.card.importance,
        }));
    }
    const wsHits = await this.persisted.getRelevant(query, limit);
    const globalHits = await this.globalPersisted.getRelevant(query, limit);

    const merged = new Map<string, { entry: PersistedEntry; score: number }>();

    // Project/workspace memories get a weight multiplier of 1.0
    wsHits.forEach((entry, idx) => {
      const score = (limit - idx) * 1.0;
      merged.set("ws:" + entry.id, { entry, score });
    });

    // Global memories get a weight multiplier of 0.7
    let globalCorrectionCount = 0;
    globalHits.forEach((entry, idx) => {
      const isCorrection = isCorrectionEntry(entry);
      if (isCorrection && globalCorrectionCount++ >= 3) return;
      const score = (limit - idx) * 0.7;
      const key = "global:" + entry.id;
      merged.set(key, { entry, score });
    });

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.entry);
  }

  // --- Cognitive Layer (M1) ---
  link(source: any, relation: string, target: any): void {
    this.persisted.link(source, relation, target);
  }

  linkSessionToEntities(sessionId: string, summary: string, files: string[], tasks: string[]): void {
    this.persisted.linkSessionToEntities(sessionId, summary, files, tasks);
  }

  addPractice(pattern: string, commands: string[], files: string[]): void {
    this.persisted.addPractice(pattern, commands, files);
  }

  // --- Scratchpad（对外 API）---
  setNote(key: string, value: string): void {
    this.scratchpad.set(key, value);
  }

  getNote(key: string): string | undefined {
    return this.scratchpad.get(key);
  }

  deleteNote(key: string): void {
    this.scratchpad.delete(key);
  }

  // --- Conversation（对外 API）---
  addConversationTurn(role: string, content: string): void {
    this.conversation.add(role, content);
  }

  getConversationCount(): number {
    return this.conversation.count();
  }

  // --- Scratchpad → Persisted（笔记提升为持久记忆）---
  promoteNoteToMemory(key: string, importance: number = 0.6): boolean {
    const value = this.scratchpad.get(key);
    if (!value) return false;
    this.persisted.add("[笔记->记忆] " + key + ": " + value, "manual", importance);
    this.scratchpad.delete(key);
    return true;
  }

  // --- 统一接口：格式化提示字符串 ---
  formatPromptForContext(limit: number = 10): string | null {
    const parts: string[] = [];
    const scratchpadStr = this.scratchpad.formatForPrompt();
    if (scratchpadStr) parts.push(scratchpadStr);
    const persistedStr = this.persisted.formatForPrompt(limit);
    if (persistedStr) parts.push(persistedStr);
    const globalStr = this.globalPersisted.formatForPrompt(limit);
    if (globalStr) parts.push("[全局记忆]\n" + globalStr);
    if (parts.length === 0) return null;
    return parts.join("\n\n");
  }

  // --- 统一接口：保存到磁盘 ---
  async saveToDisk(): Promise<void> {
    await this.globalPersisted.saveToDisk();
    await this.persisted.saveToDisk();
  }

  // --- 会话重置（不清持久化）---
  resetSession(): void {
    this.scratchpad.clear();
    this.conversation.clear();
  }

  // --- 全量导出（用于压缩合并）---
  exportPersisted(): PersistedEntry[] {
    return this.persisted.getAll();
  }

  /** Global-scope entries, so the desktop editor can list and edit what every workspace shares. */
  exportGlobalPersisted(): PersistedEntry[] {
    return this.globalPersisted.getAll();
  }

  // --- 全量导入（用于压缩合并后恢复）---
  importPersisted(entries: PersistedEntry[]): void {
    this.persisted.merge(entries);
  }

  importScopedPersisted(entries: PersistedEntry[], scope: "global" | "workspace"): void {
    if (scope === "global") this.globalPersisted.merge(entries);
    else this.persisted.merge(entries);
  }

  compactPersisted(maxEntries: number): void {
    this.persisted.compact(maxEntries);
  }

  getWorkspaceMemoryDir(): string {
    return this.workspaceMemoryDir;
  }

  getGlobalMemoryDir(): string {
    return this.globalMemoryDir;
  }

  getPersistenceStatus(): {
    workspace: { readOnly: boolean; reason?: string };
    global: { readOnly: boolean; reason?: string };
  } {
    return {
      workspace: this.persisted.getPersistenceStatus(),
      global: this.globalPersisted.getPersistenceStatus(),
    };
  }

  searchMemoryCards(query: string, options: { scopes?: MemoryCardScope[]; limit?: number } = {}): MemorySearchHit[] {
    return this.cardIndex?.search(query, {
      scopes: options.scopes ?? ["global", "workspace"],
      limit: options.limit ?? 5,
    }) ?? [];
  }

  getMemoryCard(id: string): MemoryCard | null {
    return this.cardIndex?.get(id) ?? null;
  }

  getAlwaysVisibleMemoryCards(): MemoryCard[] {
    return this.cardIndex?.getAlwaysVisible(["global", "workspace"]) ?? [];
  }

  private toMemoryCard(entry: PersistedEntry, scope: "global" | "workspace", now: number): MemoryCard {
    return {
      id: this.cardId(scope, entry.id),
      kind: this.inferMemoryKind(entry),
      scope,
      content: entry.content,
      sourceEventIds: [],
      confidence: Math.max(0.5, entry.importance),
      importance: entry.importance,
      sensitivity: inferMemorySensitivity(entry.content),
      createdAt: entry.createdAt,
      lastAccessedAt: now,
    };
  }

  private upsertMemoryCard(entry: PersistedEntry, scope: "global" | "workspace"): void {
    if (!this.cardIndex) return;
    this.cardIndex.upsert(this.toMemoryCard(entry, scope, Date.now()));
  }

  private cardId(scope: "global" | "workspace", id: string): string {
    return `${scope}:${id}`;
  }

  private inferMemoryKind(entry: PersistedEntry): MemoryCardKind {
    const content = entry.content.toLowerCase();
    if (entry.source === "user-correction" || /必须|不要|禁止|must|never/.test(content)) return "constraint";
    if (/偏好|prefer|喜欢/.test(content)) return "preference";
    if (/失败|error|failed/.test(content)) return "failure";
    if (/决定|采用|decision/.test(content)) return "decision";
    if (/practice|最佳实践|正确流程/.test(content)) return "practice";
    return "fact";
  }
}

// --- extractDreamMemories（AutoDream 提取记忆）---

interface DreamContext {
  turnCount: number;
  transcript: string[];
}

interface DreamConfig {
  enabled: boolean;
  turnThreshold: number;
  transcriptWindow?: number;
}

export async function extractDreamMemories(
  ctx: DreamContext,
  config: DreamConfig
): Promise<string[]> {
  if (ctx.turnCount < config.turnThreshold) return [];

  const recent = ctx.transcript.slice(-(config.transcriptWindow ?? 4));
  const combined = recent.join("\n---\n");

  const patterns = [
    /(?:记住|记得|重要|不要忘记)[：:]\s*(.+)/gi,
    /(?:项目|技术栈|框架)[：:]\s*(\S+)/gi,
    /(?:工作目录)[：:]\s*(\S+)/gi,
    /(?:使用|调用)[：:]\s*(\S+)/gi,
    /([/\.a-zA-Z0-9_-]+\.(?:ts|js|py|md|json|yml|yaml|sh))/g,
  ];

  const memories: string[] = [];
  for (const pat of patterns) {
    let match;
    while ((match = pat.exec(combined)) !== null) {
      memories.push(match[1].trim());
    }
  }

  return Array.from(new Set(memories));
}
