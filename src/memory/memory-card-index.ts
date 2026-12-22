import Database from "better-sqlite3";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type MemoryCardKind = "preference" | "constraint" | "fact" | "decision" | "practice" | "failure";
export type MemoryCardScope = "global" | "workspace" | "project" | "session";
export type MemorySensitivity = "public" | "internal" | "sensitive" | "secret";

export interface MemoryCard {
  id: string;
  kind: MemoryCardKind;
  scope: MemoryCardScope;
  content: string;
  sourceEventIds: string[];
  confidence: number;
  importance: number;
  sensitivity: MemorySensitivity;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt?: number;
  supersedes?: string;
}

export interface MemorySearchHit {
  card: MemoryCard;
  score: number;
  reason: string;
}

export interface MemoryCardIndexOptions {
  memoryDir: string;
  now?: () => number;
}

export function inferMemorySensitivity(content: string): MemorySensitivity {
  if (
    /\b(?:sk|api)[-_][A-Za-z0-9_-]{8,}\b/.test(content) ||
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/.test(content) ||
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(content) ||
    /-----BEGIN (?:(?:RSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----/.test(content) ||
    /Authorization\s*:\s*Bearer\s+\S{8,}/i.test(content) ||
    /["']?(?:[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL)|DATABASE_URL)["']?\s*[=:]\s*["']?[^"'\s,}<]{8,}/i.test(content) ||
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i.test(content)
  ) return "secret";
  if (/\b(?:身份证|手机号|住址|private key|私钥)\b/i.test(content)) return "sensitive";
  return "internal";
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

const CARD_COLS_NO_VEC =
  "id, kind, scope, content, source_event_ids, confidence, importance, sensitivity, created_at, last_accessed_at, expires_at, supersedes";
const CARD_COLS_WITH_VEC = `${CARD_COLS_NO_VEC}, vector`;

interface VectorWithNorm {
  vec: Float32Array;
  norm: number;
}

function computeNorm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  return Math.sqrt(sum);
}

function cosinePrecomputed(
  left: VectorWithNorm | null,
  right: VectorWithNorm | null,
): number {
  if (!left || !right || left.vec.length === 0 || left.vec.length !== right.vec.length) return 0;
  if (left.norm === 0 || right.norm === 0) return 0;
  let dot = 0;
  const a = left.vec;
  const b = right.vec;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
  }
  return clamp(dot / (left.norm * right.norm));
}

function tokenize(value: string): Set<string> {
  const normalized = value.toLowerCase();
  const tokens = normalized.split(/[^\p{L}\p{N}_-]+/u).filter((token) => token.length >= 2);
  if (/\p{Script=Han}/u.test(normalized)) {
    for (let index = 0; index + 2 <= normalized.length; index++) {
      const gram = normalized.slice(index, index + 2);
      if (/^\p{Script=Han}{2}$/u.test(gram)) tokens.push(gram);
    }
  }
  return new Set(tokens);
}

export function jaccardTokens(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  if (a.size <= b.size) {
    for (const token of a) if (b.has(token)) intersection++;
  } else {
    for (const token of b) if (a.has(token)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

export class MemoryCardIndex {
  private readonly dbPath: string;
  private readonly now: () => number;
  private db: Database.Database | null = null;
  private ftsAvailable = false;
  private mutationVersion = 0;
  private stmtUpsert: Database.Statement | null = null;
  private stmtFtsDelete: Database.Statement | null = null;
  private stmtFtsInsert: Database.Statement | null = null;
  private stmtDelete: Database.Statement | null = null;
  private stmtTouch: Database.Statement | null = null;
  private stmtGet: Database.Statement | null = null;

  constructor(options: MemoryCardIndexOptions) {
    this.dbPath = path.join(options.memoryDir, "memory_cards.db");
    this.now = options.now ?? (() => Date.now());
  }

  getMutationVersion(): number {
    return this.mutationVersion;
  }

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    await fs.chmod(this.dbPath, 0o600).catch(() => undefined);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_cards (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        content TEXT NOT NULL,
        source_event_ids TEXT NOT NULL,
        confidence REAL NOT NULL,
        importance REAL NOT NULL,
        sensitivity TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL,
        expires_at INTEGER,
        supersedes TEXT,
        vector BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_memory_cards_scope ON memory_cards(scope);
      CREATE INDEX IF NOT EXISTS idx_memory_cards_expiry ON memory_cards(expires_at);
    `);
    try {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_cards_fts USING fts5(id UNINDEXED, content);`);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
    this.stmtUpsert = this.db.prepare(`
      INSERT INTO memory_cards (
        id, kind, scope, content, source_event_ids, confidence, importance,
        sensitivity, created_at, last_accessed_at, expires_at, supersedes, vector
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        scope = excluded.scope,
        content = excluded.content,
        source_event_ids = excluded.source_event_ids,
        confidence = excluded.confidence,
        importance = excluded.importance,
        sensitivity = excluded.sensitivity,
        last_accessed_at = excluded.last_accessed_at,
        expires_at = excluded.expires_at,
        supersedes = excluded.supersedes,
        vector = COALESCE(excluded.vector, memory_cards.vector)
    `);
    this.stmtFtsDelete = this.ftsAvailable
      ? this.db.prepare("DELETE FROM memory_cards_fts WHERE id = ?")
      : null;
    this.stmtFtsInsert = this.ftsAvailable
      ? this.db.prepare("INSERT INTO memory_cards_fts (id, content) VALUES (?, ?)")
      : null;
    this.stmtDelete = this.db.prepare("DELETE FROM memory_cards WHERE id = ?");
    this.stmtTouch = this.db.prepare("UPDATE memory_cards SET last_accessed_at = ? WHERE id = ?");
    this.stmtGet = this.db.prepare(`SELECT ${CARD_COLS_NO_VEC} FROM memory_cards WHERE id = ?`);
    this.mutationVersion++;
  }

  private writeCard(card: MemoryCard, vector?: number[]): void {
    const normalized: MemoryCard = {
      ...card,
      content: card.content.trim(),
      confidence: clamp(card.confidence),
      importance: clamp(card.importance),
      sensitivity: card.sensitivity ?? inferMemorySensitivity(card.content),
      sourceEventIds: [...new Set(card.sourceEventIds)],
    };
    const vectorBuffer = vector ? Buffer.from(new Float32Array(vector).buffer) : null;
    this.stmtUpsert!.run(
      normalized.id,
      normalized.kind,
      normalized.scope,
      normalized.content,
      JSON.stringify(normalized.sourceEventIds),
      normalized.confidence,
      normalized.importance,
      normalized.sensitivity,
      normalized.createdAt,
      normalized.lastAccessedAt,
      normalized.expiresAt ?? null,
      normalized.supersedes ?? null,
      vectorBuffer,
    );
    if (this.ftsAvailable && this.stmtFtsDelete && this.stmtFtsInsert) {
      this.stmtFtsDelete.run(normalized.id);
      this.stmtFtsInsert.run(normalized.id, normalized.content);
    }
  }

  upsert(card: MemoryCard, vector?: number[]): void {
    const db = this.requireDb();
    db.transaction(() => {
      this.writeCard(card, vector);
    })();
    this.mutationVersion++;
  }

  upsertMany(items: Array<{ card: MemoryCard; vector?: number[] }>): void {
    if (items.length === 0) return;
    const db = this.requireDb();
    db.transaction(() => {
      for (const item of items) {
        this.writeCard(item.card, item.vector);
      }
    })();
    this.mutationVersion++;
  }

  remove(id: string): boolean {
    const db = this.requireDb();
    const changes = db.transaction(() => {
      if (this.ftsAvailable && this.stmtFtsDelete) this.stmtFtsDelete.run(id);
      return this.stmtDelete!.run(id).changes;
    })();
    if (changes > 0) this.mutationVersion++;
    return changes > 0;
  }

  search(query: string, options: {
    scopes: MemoryCardScope[];
    limit?: number;
    queryVector?: number[];
    includeSensitive?: boolean;
    mmrLambda?: number;
  }): MemorySearchHit[] {
    const db = this.requireDb();
    const limit = Math.max(1, options.limit ?? 5);
    const now = this.now();
    const placeholders = options.scopes.map(() => "?").join(",");
    if (!placeholders) return [];

    // Lightweight supersedes scan ensures sensitive/secret superseding cards still suppress old cards.
    const superseded = new Set<string>();
    const supRows = db.prepare(`
      SELECT supersedes FROM memory_cards
      WHERE scope IN (${placeholders})
        AND supersedes IS NOT NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `).all(...options.scopes, now) as Array<{ supersedes: string }>;
    for (const r of supRows) {
      if (r.supersedes) superseded.add(String(r.supersedes));
    }

    const useVector = Boolean(options.queryVector && options.queryVector.length > 0);
    const cols = useVector ? CARD_COLS_WITH_VEC : CARD_COLS_NO_VEC;
    const sensitivityClause = options.includeSensitive
      ? ""
      : "AND sensitivity NOT IN ('sensitive', 'secret')";
    const rows = db.prepare(`
      SELECT ${cols} FROM memory_cards
      WHERE scope IN (${placeholders})
        ${sensitivityClause}
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY importance DESC, last_accessed_at DESC
    `).all(...options.scopes, now) as Array<Record<string, unknown>>;

    const queryVec: VectorWithNorm | null = useVector
      ? (() => {
          const vec = new Float32Array(options.queryVector!);
          return { vec, norm: computeNorm(vec) };
        })()
      : null;

    const queryTokens = tokenize(query);
    // 非空 query 的相关性门槛：仅先验分数不足以证明记忆与当前任务相关。
    const minSemantic = 0.2;
    const scored: Array<{
      card: MemoryCard;
      vector: VectorWithNorm | null;
      contentTokens: Set<string>;
      score: number;
      keyword: number;
      semantic: number;
      reason: string;
    }> = [];

    for (const row of rows) {
      const card = this.rowToCard(row);
      if (superseded.has(card.id)) continue;
      const contentLower = card.content.toLowerCase();
      const contentTokens = tokenize(card.content);
      let matches = 0;
      for (const token of queryTokens) {
        if (contentTokens.has(token) || contentLower.includes(token)) matches++;
      }
      const keyword = queryTokens.size === 0 ? 0 : matches / queryTokens.size;
      const vector = useVector ? this.rowVector(row) : null;
      const semantic = useVector ? cosinePrecomputed(queryVec, vector) : 0;
      const ageDays = Math.max(0, now - card.createdAt) / 86_400_000;
      const recency = Math.pow(0.97, ageDays);
      const score = keyword * 0.45 + semantic * 0.35 + card.importance * 0.12 + card.confidence * 0.04 + recency * 0.04;

      // 空 query 用于列举；非空 query 必须有词法或语义证据，零命中时 abstain。
      const keep = queryTokens.size === 0 ? score > 0 : keyword > 0 || semantic >= minSemantic;
      if (!keep) continue;

      const reasons = [
        keyword > 0 ? `keyword=${keyword.toFixed(2)}` : "",
        semantic > 0 ? `vector=${semantic.toFixed(2)}` : "",
        `importance=${card.importance.toFixed(2)}`,
        recency > 0.5 ? "recent" : "",
      ].filter(Boolean);
      scored.push({ card, vector, contentTokens, score, keyword, semantic, reason: reasons.join(", ") });
    }

    scored.sort((left, right) => right.score - left.score || left.card.id.localeCompare(right.card.id));

    // Incremental O(K·N) MMR preserving exact ascending-index tie-breaking.
    const selected: typeof scored = [];
    const targetCount = Math.min(limit, scored.length);
    const lambda = Math.max(0, Math.min(1, options.mmrLambda ?? 0.7));
    const maxSim = new Float64Array(scored.length);
    const chosenFlags = new Uint8Array(scored.length);

    for (let round = 0; round < targetCount; round++) {
      let bestIndex = -1;
      let bestMmr = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < scored.length; index++) {
        if (chosenFlags[index]) continue;
        const mmr = lambda * scored[index].score - (1 - lambda) * maxSim[index];
        if (mmr > bestMmr) {
          bestMmr = mmr;
          bestIndex = index;
        }
      }
      if (bestIndex < 0) break;
      chosenFlags[bestIndex] = 1;
      const chosen = scored[bestIndex];
      selected.push(chosen);
      if (round + 1 < targetCount) {
        for (let index = 0; index < scored.length; index++) {
          if (chosenFlags[index]) continue;
          const candidate = scored[index];
          const vectorSimilarity = useVector ? cosinePrecomputed(candidate.vector, chosen.vector) : 0;
          const textSimilarity = jaccardTokens(candidate.contentTokens, chosen.contentTokens);
          const sim = vectorSimilarity * 0.7 + textSimilarity * 0.3;
          if (sim > maxSim[index]) maxSim[index] = sim;
        }
      }
    }

    if (selected.length > 0) {
      db.transaction(() => {
        for (const hit of selected) this.stmtTouch!.run(now, hit.card.id);
      })();
    }
    return selected.map(({ card, score, reason }) => ({ card, score, reason }));
  }

  getAlwaysVisible(scopes: MemoryCardScope[] = ["global", "workspace", "project"]): MemoryCard[] {
    const now = this.now();
    const placeholders = scopes.map(() => "?").join(",");
    if (!placeholders) return [];
    const rows = this.requireDb().prepare(`
      SELECT ${CARD_COLS_NO_VEC} FROM memory_cards
      WHERE scope IN (${placeholders})
        AND kind IN ('preference', 'constraint')
        AND sensitivity NOT IN ('sensitive', 'secret')
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY importance DESC, id ASC
      LIMIT 20
    `).all(...scopes, now) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToCard(row));
  }

  get(id: string): MemoryCard | null {
    this.requireDb();
    const row = this.stmtGet!.get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const card = this.rowToCard(row);
    return ["sensitive", "secret"].includes(card.sensitivity) ? null : card;
  }

  close(): void {
    this.stmtUpsert = null;
    this.stmtFtsDelete = null;
    this.stmtFtsInsert = null;
    this.stmtDelete = null;
    this.stmtTouch = null;
    this.stmtGet = null;
    this.db?.close();
    this.db = null;
  }

  private rowToCard(row: Record<string, unknown>): MemoryCard {
    return {
      id: String(row.id),
      kind: String(row.kind) as MemoryCardKind,
      scope: String(row.scope) as MemoryCardScope,
      content: String(row.content),
      sourceEventIds: JSON.parse(String(row.source_event_ids ?? "[]")) as string[],
      confidence: Number(row.confidence),
      importance: Number(row.importance),
      sensitivity: String(row.sensitivity) as MemorySensitivity,
      createdAt: Number(row.created_at),
      lastAccessedAt: Number(row.last_accessed_at),
      ...(row.expires_at ? { expiresAt: Number(row.expires_at) } : {}),
      ...(row.supersedes ? { supersedes: String(row.supersedes) } : {}),
    };
  }

  private rowVector(row: Record<string, unknown>): VectorWithNorm | null {
    if (!row.vector) return null;
    const buffer = row.vector as Buffer;
    if (buffer.byteLength === 0 || buffer.byteLength % 4 !== 0) return null;
    const vec =
      buffer.byteOffset % 4 === 0
        ? new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4)
        : new Float32Array(
            buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
          );
    return { vec, norm: computeNorm(vec) };
  }

  private requireDb(): Database.Database {
    if (!this.db) throw new Error("memory card index is not initialized");
    return this.db;
  }
}
