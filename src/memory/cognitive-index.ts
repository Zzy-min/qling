// ============================================================
// 轻灵 - Cognitive Index (v0.5)
// 结合向量、图谱与经验蒸馏的综合认知引擎
// ============================================================

import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import * as path from "path";
import * as fs from "fs/promises";
import { existsSync } from "fs";
import type { PersistedEntry } from "../types.js";

export interface SemanticSearchResult {
  entry: PersistedEntry;
  score: number;
  source: "vector" | "keyword" | "graph" | "practice";
}

export interface distilledPractice {
  id: string;
  task_pattern: string;
  successful_commands: string[];
  files_involved: string[];
  confidence: number;
}

export class CognitiveIndex {
  private db!: Database.Database;
  private dbPath: string;
  private symbolWriteVersion = 0;
  private symbolCache: {
    writeVersion: number;
    dataVersion: number;
    symbols: { file: string; name: string; type: string; line: number; signature: string }[];
  } | null = null;
  private stmtGetAllSymbols: Database.Statement | null = null;

  constructor(memoryDir: string) {
    this.dbPath = path.join(memoryDir, "cognitive_knowledge.db");
  }

  async init(): Promise<void> {
    const dir = path.dirname(this.dbPath);
    if (!existsSync(dir)) {
      await fs.mkdir(dir, { recursive: true });
    }

    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");

    // 1. 向量存储表
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS embeddings (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        vector BLOB NOT NULL,
        metadata TEXT,
        created_at INTEGER NOT NULL
      )
    `);

    // 2. 知识图谱表 (Entity-Relation-Entity)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kg_nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL, -- task, file, command, technology
        label TEXT NOT NULL,
        metadata TEXT,
        last_seen INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kg_nodes_type ON kg_nodes(type);
      CREATE TABLE IF NOT EXISTS kg_edges (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        relation TEXT NOT NULL, -- uses, writes, reads, part_of
        weight REAL DEFAULT 1.0,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        observed_at TEXT NOT NULL,
        superseded_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kg_edges_relation_source ON kg_edges(relation, source);
    `);

    this.migrateBiTemporalColumns();

    // 3. 经验蒸馏表 (Best Practices)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS distilled_practices (
        id TEXT PRIMARY KEY,
        task_pattern TEXT UNIQUE NOT NULL,
        action_json TEXT NOT NULL, -- 成功执行的指令序列
        context_json TEXT NOT NULL, -- 涉及的文件与前置条件
        confidence REAL DEFAULT 1.0,
        hit_count INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL
      )
    `);

    // Ensure existing tables enforce the unique index on task_pattern
    try {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_distilled_practices_task_pattern ON distilled_practices(task_pattern);
      `);
    } catch (err) {
      console.warn("[CognitiveIndex] Failed to create unique index, attempting deduplication:", (err as Error).message);
      try {
        this.db.exec(`
          DELETE FROM distilled_practices
          WHERE id NOT IN (
            SELECT MIN(id) FROM distilled_practices GROUP BY task_pattern
          );
        `);
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_distilled_practices_task_pattern ON distilled_practices(task_pattern);
        `);
      } catch (dedupErr) {
        console.error("[CognitiveIndex] Deduplication and index migration failed:", (dedupErr as Error).message);
      }
    }
    this.stmtGetAllSymbols = this.db.prepare(`
      SELECT n.label, n.metadata, e.target
      FROM kg_nodes n
      JOIN kg_edges e ON n.id = e.source
      WHERE n.type = 'symbol' AND e.relation = 'part_of' AND e.valid_to IS NULL
    `);
  }

  private invalidateSymbolCache(): void {
    this.symbolWriteVersion++;
    this.symbolCache = null;
  }

  private migrateBiTemporalColumns(): void {
    const edgeCols = new Set(
      (this.db.prepare("PRAGMA table_info(kg_edges)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!edgeCols.has("id")) {
      const nowIso = new Date().toISOString();
      const hasValidFrom = edgeCols.has("valid_from");
      const hasValidTo = edgeCols.has("valid_to");
      const hasObservedAt = edgeCols.has("observed_at");
      const hasSupersededBy = edgeCols.has("superseded_by");
      const existingRows = this.db
        .prepare(
          `SELECT source, target, relation, weight${
            hasValidFrom ? ", valid_from" : ""
          }${hasValidTo ? ", valid_to" : ""}${
            hasObservedAt ? ", observed_at" : ""
          }${hasSupersededBy ? ", superseded_by" : ""} FROM kg_edges`
        )
        .all() as Array<{
        source: string;
        target: string;
        relation: string;
        weight?: number;
        valid_from?: string | null;
        valid_to?: string | null;
        observed_at?: string | null;
        superseded_by?: string | null;
      }>;

      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE kg_edges_v2 (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            relation TEXT NOT NULL,
            weight REAL DEFAULT 1.0,
            valid_from TEXT NOT NULL,
            valid_to TEXT,
            observed_at TEXT NOT NULL,
            superseded_by TEXT
          );
        `);
        const insert = this.db.prepare(`
          INSERT INTO kg_edges_v2 (id, source, target, relation, weight, valid_from, valid_to, observed_at, superseded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const r of existingRows) {
          insert.run(
            randomUUID(),
            r.source,
            r.target,
            r.relation,
            typeof r.weight === "number" ? r.weight : 1.0,
            r.valid_from || nowIso,
            r.valid_to ?? null,
            r.observed_at || r.valid_from || nowIso,
            r.superseded_by ?? null
          );
        }
        this.db.exec("DROP TABLE kg_edges; ALTER TABLE kg_edges_v2 RENAME TO kg_edges;");
      })();
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_kg_edges_active_unique
        ON kg_edges(source, target, relation) WHERE valid_to IS NULL;
      CREATE INDEX IF NOT EXISTS idx_kg_edges_active
        ON kg_edges(source, relation) WHERE valid_to IS NULL;
    `);

    const embCols = new Set(
      (this.db.prepare("PRAGMA table_info(embeddings)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!embCols.has("scope_key")) {
      this.db.exec("ALTER TABLE embeddings ADD COLUMN scope_key TEXT");
    }
    if (!embCols.has("valid_to")) {
      this.db.exec("ALTER TABLE embeddings ADD COLUMN valid_to TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_embeddings_scope_active ON embeddings(scope_key, valid_to)"
    );
  }

  // --- 向量操作 ---

  upsertVector(
    entry: PersistedEntry,
    vector: number[],
    opts?: { scopeKey?: string; validTo?: string | null }
  ): void {
    const vectorBuffer = Buffer.from(new Float32Array(vector).buffer);
    const stmt = this.db.prepare(`
      INSERT INTO embeddings (id, content, vector, metadata, created_at, scope_key, valid_to)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        vector = excluded.vector,
        metadata = excluded.metadata,
        scope_key = COALESCE(excluded.scope_key, embeddings.scope_key),
        valid_to = excluded.valid_to
    `);
    stmt.run(
      entry.id,
      entry.content,
      vectorBuffer,
      JSON.stringify({ source: entry.source, importance: entry.importance }),
      entry.createdAt,
      opts?.scopeKey ?? null,
      opts?.validTo ?? null
    );
  }

  /** 删除一个主记忆的向量投影；删除后该 id 不再参与语义检索。 */
  removeVector(id: string): boolean {
    if (!this.db) return false;
    return this.db.prepare("DELETE FROM embeddings WHERE id = ?").run(id).changes > 0;
  }

  searchVector(
    queryVector: number[],
    limit: number = 10,
    opts?: { scopeKey?: string; includeExpired?: boolean }
  ): SemanticSearchResult[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const capacity = Math.floor(limit);
    if (!capacity) return [];
    type Candidate = { id: string; score: number; order: number };
    // Worst candidate at the root; ties retain the original database order.
    const heap: Candidate[] = [];
    const worse = (a: Candidate, b: Candidate) => a.score < b.score || (a.score === b.score && a.order > b.order);
    const queryNorm = Math.sqrt(queryVector.reduce((sum, value) => sum + value * value, 0));
    const whereClauses: string[] = [];
    const params: unknown[] = [];
    if (!opts?.includeExpired) {
      whereClauses.push("valid_to IS NULL");
    }
    if (opts?.scopeKey !== undefined) {
      whereClauses.push("scope_key = ?");
      params.push(opts.scopeKey);
    }
    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    let order = 0;
    for (const row of this.db.prepare(`SELECT id, vector FROM embeddings${whereSql}`).iterate(...params) as Iterable<{ id: string; vector: Buffer }>) {
      const vector = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4);
      let dot = 0, norm = 0;
      if (vector.length === queryVector.length) {
        for (let i = 0; i < vector.length; i++) {
          dot += queryVector[i] * vector[i];
          norm += vector[i] * vector[i];
        }
      }
      const similarity = dot / (queryNorm * Math.sqrt(norm));
      const candidate = { id: row.id, score: Number.isNaN(similarity) ? 0 : similarity, order: order++ };
      if (heap.length < capacity) {
        heap.push(candidate);
        let child = heap.length - 1;
        while (child > 0) {
          const parent = (child - 1) >> 1;
          if (!worse(heap[child], heap[parent])) break;
          [heap[child], heap[parent]] = [heap[parent], heap[child]];
          child = parent;
        }
      } else if (worse(heap[0], candidate)) {
        heap[0] = candidate;
        let parent = 0;
        while (parent * 2 + 1 < heap.length) {
          let child = parent * 2 + 1;
          if (child + 1 < heap.length && worse(heap[child + 1], heap[child])) child++;
          if (!worse(heap[child], heap[parent])) break;
          [heap[child], heap[parent]] = [heap[parent], heap[child]];
          parent = child;
        }
      }
    }
    const lookup = this.db.prepare("SELECT id, content, metadata, created_at FROM embeddings WHERE id = ?");
    return heap.sort((a, b) => b.score - a.score || a.order - b.order).map(({ id, score }) => {
      const row = lookup.get(id) as { id: string; content: string; metadata: string | null; created_at: number };
      const metadata = JSON.parse(row.metadata || "{}");
      return {
        entry: {
          id: row.id,
          content: row.content,
          source: metadata.source || "unknown",
          importance: metadata.importance || 0.5,
          createdAt: row.created_at,
        },
        score,
        source: "vector" as const,
      };
    });
  }

  // --- 知识图谱操作 ---

  link(
    source: { id: string; type: string; label: string },
    relation: string,
    target: { id: string; type: string; label: string },
    opts?: { validFrom?: string; observedAt?: string; weight?: number }
  ): void {
    const upsertNode = this.db.prepare(`
      INSERT INTO kg_nodes (id, type, label, last_seen)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen
    `);

    const upsertEdge = this.db.prepare(`
      INSERT INTO kg_edges (id, source, target, relation, weight, valid_from, valid_to, observed_at, superseded_by)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
      ON CONFLICT(source, target, relation) WHERE valid_to IS NULL DO UPDATE SET
        weight = weight + 0.1,
        observed_at = excluded.observed_at
    `);

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const validFrom = opts?.validFrom ?? nowIso;
    const observedAt = opts?.observedAt ?? nowIso;
    const weight = opts?.weight ?? 1.0;
    this.db.transaction(() => {
      upsertNode.run(source.id, source.type, source.label, now);
      upsertNode.run(target.id, target.type, target.label, now);
      upsertEdge.run(randomUUID(), source.id, target.id, relation, weight, validFrom, observedAt);
    })();
    this.invalidateSymbolCache();
  }

  invalidateEdge(
    source: string,
    relation: string,
    target?: string,
    opts?: { validTo?: string; supersededBy?: string }
  ): number {
    const validTo = opts?.validTo ?? new Date().toISOString();
    const supersededBy = opts?.supersededBy ?? null;
    if (target !== undefined) {
      const changes = this.db
        .prepare(
          `UPDATE kg_edges
           SET valid_to = ?, superseded_by = COALESCE(?, superseded_by)
           WHERE source = ? AND relation = ? AND target = ? AND valid_to IS NULL`
        )
        .run(validTo, supersededBy, source, relation, target).changes;
      if (changes > 0) this.invalidateSymbolCache();
      return changes;
    }
    const changes = this.db
      .prepare(
        `UPDATE kg_edges
         SET valid_to = ?, superseded_by = COALESCE(?, superseded_by)
         WHERE source = ? AND relation = ? AND valid_to IS NULL`
      )
      .run(validTo, supersededBy, source, relation).changes;
    if (changes > 0) this.invalidateSymbolCache();
    return changes;
  }

  supersedeEdge(
    source: { id: string; type?: string; label?: string } | string,
    relation: string,
    newTarget: { id: string; type?: string; label?: string } | string,
    opts?: { weight?: number; validAt?: string }
  ): { invalidatedCount: number; validFrom: string } {
    const srcObj =
      typeof source === "string"
        ? { id: source, type: "entity", label: source }
        : { id: source.id, type: source.type ?? "entity", label: source.label ?? source.id };
    const tgtObj =
      typeof newTarget === "string"
        ? { id: newTarget, type: "entity", label: newTarget }
        : { id: newTarget.id, type: newTarget.type ?? "entity", label: newTarget.label ?? newTarget.id };

    const validAt = opts?.validAt ?? new Date().toISOString();
    let invalidatedCount = 0;

    this.db.transaction(() => {
      invalidatedCount = this.db
        .prepare(
          `UPDATE kg_edges
           SET valid_to = ?, superseded_by = ?
           WHERE source = ? AND relation = ? AND target != ? AND valid_to IS NULL`
        )
        .run(validAt, tgtObj.id, srcObj.id, relation, tgtObj.id).changes;

      this.link(srcObj, relation, tgtObj, {
        validFrom: validAt,
        observedAt: validAt,
        weight: opts?.weight,
      });
    })();

    return { invalidatedCount, validFrom: validAt };
  }

  getActiveEdges(
    source?: string,
    relation?: string,
    opts?: { includeHistorical?: boolean; asOf?: string }
  ): Array<{
    source: string;
    target: string;
    relation: string;
    weight: number;
    valid_from: string | null;
    valid_to: string | null;
    observed_at: string | null;
    superseded_by: string | null;
    id?: string;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (source !== undefined) {
      clauses.push("source = ?");
      params.push(source);
    }
    if (relation !== undefined) {
      clauses.push("relation = ?");
      params.push(relation);
    }
    if (opts?.asOf) {
      clauses.push("(valid_from IS NULL OR valid_from <= ?)");
      clauses.push("(valid_to IS NULL OR valid_to > ?)");
      params.push(opts.asOf, opts.asOf);
    } else if (!opts?.includeHistorical) {
      clauses.push("valid_to IS NULL");
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(
        `SELECT id, source, target, relation, weight, valid_from, valid_to, observed_at, superseded_by
         FROM kg_edges ${whereSql}
         ORDER BY observed_at DESC, weight DESC`
      )
      .all(...params) as Array<{
      id: string;
      source: string;
      target: string;
      relation: string;
      weight: number;
      valid_from: string | null;
      valid_to: string | null;
      observed_at: string | null;
      superseded_by: string | null;
    }>;
  }

  linkSessionToEntities(sessionId: string, summary: string, files: string[], tasks: string[]): void {
    const sessionNode = { id: `session:${sessionId}`, type: "session", label: summary };
    for (const file of files) {
      const fileNode = { id: `file:${file}`, type: "file", label: file };
      this.link(sessionNode, "modifies", fileNode);
    }
    for (const task of tasks) {
      const taskNode = { id: `task:${task}`, type: "task", label: task };
      this.link(sessionNode, "executes", taskNode);
    }
  }

  // --- 经验蒸馏操作 ---

  addPractice(practice: Omit<distilledPractice, "hit_count" | "created_at">): void {
    const stmt = this.db.prepare(`
      INSERT INTO distilled_practices (id, task_pattern, action_json, context_json, confidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_pattern) DO UPDATE SET
        hit_count = hit_count + 1,
        confidence = (confidence + excluded.confidence) / 2.0
    `);
    stmt.run(
      practice.id,
      practice.task_pattern,
      JSON.stringify(practice.successful_commands),
      JSON.stringify(practice.files_involved),
      practice.confidence,
      Date.now()
    );
  }

  getRelatedPractices(query: string): any[] {
    // 简单的关键词模式匹配，后期可升级为向量检索
    return this.db.prepare(`
      SELECT * FROM distilled_practices
      WHERE task_pattern LIKE ?
      ORDER BY confidence DESC, hit_count DESC
      LIMIT 3
    `).all(`%${query}%`);
  }

  // --- 符号索引相关操作 ---
  upsertSymbolNode(fileRelativePath: string, symbol: { name: string; type: string; line: number; signature: string }): void {
    const fileId = `file:${fileRelativePath}`;
    const symbolId = `symbol:${fileRelativePath}:${symbol.name}`;
    const now = Date.now();

    const upsertNode = this.db.prepare(`
      INSERT INTO kg_nodes (id, type, label, metadata, last_seen)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        metadata = excluded.metadata,
        last_seen = excluded.last_seen
    `);

    const nowIso = new Date(now).toISOString();
    const upsertEdge = this.db.prepare(`
      INSERT INTO kg_edges (id, source, target, relation, weight, valid_from, valid_to, observed_at, superseded_by)
      VALUES (?, ?, ?, ?, 1.0, ?, NULL, ?, NULL)
      ON CONFLICT(source, target, relation) WHERE valid_to IS NULL DO UPDATE SET
        weight = weight + 0.1,
        observed_at = excluded.observed_at
    `);

    this.db.transaction(() => {
      upsertNode.run(fileId, "file", fileRelativePath, null, now);
      const meta = JSON.stringify({ kind: symbol.type, line: symbol.line, signature: symbol.signature });
      upsertNode.run(symbolId, "symbol", symbol.name, meta, now);
      upsertEdge.run(randomUUID(), symbolId, fileId, "part_of", nowIso, nowIso);
    })();
    this.invalidateSymbolCache();
  }

  getSymbolsForFile(fileRelativePath: string): { name: string; type: string; line: number; signature: string }[] {
    const fileId = `file:${fileRelativePath}`;
    const stmt = this.db.prepare(`
      SELECT n.id, n.label, n.metadata
      FROM kg_nodes n
      JOIN kg_edges e ON n.id = e.source
      WHERE e.target = ? AND e.relation = 'part_of' AND e.valid_to IS NULL AND n.type = 'symbol'
    `);
    const rows = stmt.all(fileId) as any[];
    return rows.map((r) => {
      const meta = JSON.parse(r.metadata || "{}");
      return {
        name: r.label,
        type: meta.kind || "function",
        line: meta.line || 0,
        signature: meta.signature || "",
      };
    });
  }

  clearSymbolsForFile(fileRelativePath: string): void {
    const fileId = `file:${fileRelativePath}`;
    this.db.transaction(() => {
      this.db.prepare(`
        DELETE FROM kg_edges
        WHERE target = ? AND relation = 'part_of'
      `).run(fileId);
      this.db.prepare(`
        DELETE FROM kg_nodes
        WHERE id LIKE ? AND type = 'symbol'
      `).run(`symbol:${fileRelativePath}:%`);
    })();
    this.invalidateSymbolCache();
  }

  getAllSymbols(): { file: string; name: string; type: string; line: number; signature: string }[] {
    if (!this.db) return [];
    const dataVersion = Number(this.db.pragma("data_version", { simple: true }) ?? 0);
    if (
      this.symbolCache &&
      this.symbolCache.writeVersion === this.symbolWriteVersion &&
      this.symbolCache.dataVersion === dataVersion
    ) {
      return this.symbolCache.symbols;
    }
    const stmt =
      this.stmtGetAllSymbols ??
      (this.stmtGetAllSymbols = this.db.prepare(`
      SELECT n.label, n.metadata, e.target
      FROM kg_nodes n
      JOIN kg_edges e ON n.id = e.source
      WHERE n.type = 'symbol' AND e.relation = 'part_of' AND e.valid_to IS NULL
    `));
    const rows = stmt.all() as any[];
    const symbols = rows.map((r) => {
      const meta = JSON.parse(r.metadata || "{}");
      const file = r.target.startsWith("file:") ? r.target.substring(5) : r.target;
      return {
        file,
        name: r.label,
        type: meta.kind || "function",
        line: meta.line || 0,
        signature: meta.signature || "",
      };
    });
    this.symbolCache = {
      writeVersion: this.symbolWriteVersion,
      dataVersion,
      symbols,
    };
    return symbols;
  }

  // --- 辅助工具 ---

  close(): void {
    this.stmtGetAllSymbols = null;
    this.symbolCache = null;
    this.db.close();
  }
}
