#!/usr/bin/env node
/**
 * QLING 12.0 — Safe Conversation History Cleanup Tool (Dry-Run by Default)
 *
 * SAFETY CONTRACT:
 * - Default mode is 100% READ-ONLY (`--dry-run`).
 * - Actual deletion ONLY runs when BOTH `--execute` AND `--confirm-delete-conversations`
 *   are explicitly passed on the command line after human confirmation.
 * - NEVER deletes `.env`, `config.yaml`, `auth/`, `mcp-servers.json`, `skills/`,
 *   `missions/`, `memory/` (long-term facts/practices/KG), `repo-index/`, or workspace files.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const CONVERSATION_HISTORY_TARGETS = [
  { relDir: "sessions", category: "对话会话快照与备份 (sessions/*.json, *.bak)" },
  { relDir: "runs", category: "单次执行轨迹日志 (runs/**/*.jsonl)" },
  { relDir: "run-checkpoints", category: "运行期临时检查点与工作区补丁快照 (run-checkpoints/**)" },
  { relDir: "session-tasks", category: "会话级子任务状态 (session-tasks/**)" },
  { relDir: "session-goals", category: "会话级目标状态 (session-goals/**)" },
  { relDir: "tmp", category: "会话临时缓存文件 (tmp/**)" },
  { relDir: "diagnostics", category: "导出的会话诊断快照 (diagnostics/**)" },
];

const PROTECTED_ITEMS = [
  { relPath: ".env", role: "全局模型与环境变量配置" },
  { relPath: "config.yaml", role: "全局 YAML 配置" },
  { relPath: "auth", role: "Provider 认证凭据存储" },
  { relPath: "mcp-servers.json", role: "MCP 服务注册配置" },
  { relPath: "skills", role: "已安装与自进化技能库" },
  { relPath: "missions", role: "Mission 长期使命定义与状态事件" },
  { relPath: "memory", role: "长期记忆数据库 (memory.json + SQLite cognitive_index.db)" },
  { relPath: "repo-index", role: "代码仓语义索引缓存" },
];

async function collectFilesRecursive(dirPath) {
  if (!existsSync(dirPath)) return [];
  const out = [];
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(full);
          out.push({ path: full, bytes: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore transient file race
        }
      }
    }
  }
  return out;
}

async function inspectMissionsReadOnly(stateDir, sessionIdsToDelete) {
  const missionsDir = path.join(stateDir, "missions");
  if (!existsSync(missionsDir)) return { missionFiles: 0, missions: [], linkedToDeletingSessions: [] };
  const entries = await fs.readdir(missionsDir, { withFileTypes: true });
  const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".json"));
  const missions = [];
  const linkedToDeletingSessions = [];
  for (const f of jsonFiles) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(missionsDir, f.name), "utf8"));
      const item = {
        id: raw.id ?? f.name,
        name: raw.name ?? "(unnamed)",
        status: raw.status ?? "unknown",
        sessionId: raw.sessionId ?? null,
      };
      missions.push(item);
      if (item.sessionId && sessionIdsToDelete.has(`${item.sessionId}.json`)) {
        linkedToDeletingSessions.push(item);
      }
    } catch {
      // ignore non-mission json
    }
  }
  return { missionFiles: entries.length, missions, linkedToDeletingSessions };
}

async function inspectMemoryReadOnly(stateDir) {
  const memoryDir = path.join(stateDir, "memory");
  const result = {
    exists: existsSync(memoryDir),
    fileCount: 0,
    totalBytes: 0,
    sqliteTables: {},
  };
  if (!result.exists) return result;
  const files = await collectFilesRecursive(memoryDir);
  result.fileCount = files.length;
  result.totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);

  for (const f of files) {
    if (f.path.endsWith(".db") || f.path.endsWith(".sqlite")) {
      let db = null;
      try {
        db = new Database(f.path, { readonly: true, fileMustExist: true });
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all();
        const counts = {};
        for (const t of tables) {
          const safeName = String(t.name).replace(/"/g, '""');
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${safeName}"`).get();
          counts[t.name] = row?.c ?? 0;
        }
        result.sqliteTables[path.relative(stateDir, f.path).replace(/\\/g, "/")] = counts;
      } catch (err) {
        result.sqliteTables[path.relative(stateDir, f.path).replace(/\\/g, "/")] = {
          note: err instanceof Error ? err.message : String(err),
        };
      } finally {
        try { db?.close(); } catch {}
      }
    }
  }
  return result;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
  const args = process.argv.slice(2);
  const stateDirArg = args.find((a) => a.startsWith("--state-dir="))?.slice("--state-dir=".length);
  const stateDir = path.resolve(stateDirArg || process.env.QLING_FILE_STATE_DIR || path.join(os.homedir(), ".qling"));
  const executeRequested = args.includes("--execute");
  const explicitConfirm = args.includes("--confirm-delete-conversations");
  const dryRun = !(executeRequested && explicitConfirm);

  if (executeRequested && !explicitConfirm) {
    console.error("拒绝执行：必须同时传入 --execute 与 --confirm-delete-conversations 才允许清理真实对话历史。");
    process.exit(2);
  }

  const targetSummaries = [];
  const allFilesToDelete = [];
  const sessionFileNames = new Set();

  for (const target of CONVERSATION_HISTORY_TARGETS) {
    const absDir = path.join(stateDir, target.relDir);
    const files = await collectFilesRecursive(absDir);
    if (target.relDir === "sessions") {
      for (const f of files) sessionFileNames.add(path.basename(f.path));
    }
    const bytes = files.reduce((acc, f) => acc + f.bytes, 0);
    targetSummaries.push({
      relDir: target.relDir,
      category: target.category,
      exists: existsSync(absDir),
      fileCount: files.length,
      totalBytes: bytes,
      humanSize: formatBytes(bytes),
      sampleFiles: files.slice(0, 3).map((f) => path.relative(stateDir, f.path).replace(/\\/g, "/")),
    });
    allFilesToDelete.push(...files);
  }

  const protectedSummaries = [];
  for (const item of PROTECTED_ITEMS) {
    const abs = path.join(stateDir, item.relPath);
    if (!existsSync(abs)) {
      protectedSummaries.push({ relPath: item.relPath, role: item.role, exists: false, fileCount: 0, totalBytes: 0 });
      continue;
    }
    const st = await fs.stat(abs);
    if (st.isFile()) {
      protectedSummaries.push({
        relPath: item.relPath,
        role: item.role,
        exists: true,
        fileCount: 1,
        totalBytes: st.size,
        humanSize: formatBytes(st.size),
      });
    } else {
      const files = await collectFilesRecursive(abs);
      const bytes = files.reduce((acc, f) => acc + f.bytes, 0);
      protectedSummaries.push({
        relPath: item.relPath,
        role: item.role,
        exists: true,
        fileCount: files.length,
        totalBytes: bytes,
        humanSize: formatBytes(bytes),
      });
    }
  }

  const missionAudit = await inspectMissionsReadOnly(stateDir, sessionFileNames);
  const memoryAudit = await inspectMemoryReadOnly(stateDir);
  const totalBytesToClean = allFilesToDelete.reduce((acc, f) => acc + f.bytes, 0);

  const report = {
    mode: dryRun ? "DRY_RUN_ONLY" : "EXECUTED",
    generatedAt: new Date().toISOString(),
    stateDir,
    totalFilesToDelete: allFilesToDelete.length,
    totalBytesToDelete: totalBytesToClean,
    totalHumanSizeToDelete: formatBytes(totalBytesToClean),
    targets: targetSummaries,
    protectedPreserved: protectedSummaries,
    missionRelationshipAudit: missionAudit,
    memoryDatabaseAudit: memoryAudit,
    deletedFilesCount: 0,
  };

  if (!dryRun) {
    let deleted = 0;
    for (const f of allFilesToDelete) {
      await fs.unlink(f.path);
      deleted++;
    }
    report.deletedFilesCount = deleted;
  }

  const outArg = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);
  if (outArg) {
    await fs.mkdir(path.dirname(path.resolve(outArg)), { recursive: true });
    await fs.writeFile(path.resolve(outArg), JSON.stringify(report, null, 2), "utf8");
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("HISTORY_CLEAN_FAILED:", err);
  process.exit(1);
});
