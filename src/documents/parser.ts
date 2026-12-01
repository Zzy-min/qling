// ============================================================
// Qling 9.0 Track B — Structure-Aware Document Parser with SHA-256 Cache
// ============================================================

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { atomicWriteJson, readJsonWithBackup } from "../persistence/atomic-json.js";
import type { DocumentAST, DocumentFormat, DocumentNode } from "./types.js";

const execFileAsync = promisify(execFile);
const PARSER_CACHE_VERSION = "doc-ast-v1";

function resolveDocEngineScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidateFromDist = path.resolve(here, "../../scripts/doc_engine.py");
  if (existsSync(candidateFromDist)) return candidateFromDist;
  return path.resolve(process.cwd(), "scripts/doc_engine.py");
}

function resolvePythonExecutable(): string {
  if (process.env.QLING_PYTHON_PATH && existsSync(process.env.QLING_PYTHON_PATH)) {
    return process.env.QLING_PYTHON_PATH;
  }
  const winDefault = "C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python312\\python.exe";
  if (process.platform === "win32" && existsSync(winDefault)) return winDefault;
  return "python";
}

export async function runDocEngineCommand<T>(args: string[], timeoutMs = 120_000): Promise<T> {
  const python = resolvePythonExecutable();
  const script = resolveDocEngineScript();
  const { stdout } = await execFileAsync(python, [script, ...args], {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout) as T;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

function parseMarkdownLocally(filePath: string, content: string, fileHash: string): DocumentAST {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const nodes: DocumentNode[] = [];
  const currentSections: string[] = [];
  let idx = 0;
  let tableCount = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim();
      if (level <= 1) {
        currentSections.length = 0;
        currentSections.push(title);
      } else {
        currentSections.splice(level - 1);
        currentSections.push(title);
      }
      idx++;
      nodes.push({
        nodeId: `md_${idx}`,
        type: "heading",
        sourceFile: filePath,
        page: null,
        sectionPath: [...currentSections],
        text: title,
        style: { level },
        bbox: null,
        offset: i,
        confidence: 1,
      });
      i++;
      continue;
    }

    // Markdown table block
    if (line.trim().startsWith("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
      const tableLines: string[] = [];
      const startLine = i;
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        tableLines.push(lines[i].trim());
        i++;
      }
      tableCount++;
      idx++;
      nodes.push({
        nodeId: `md_${idx}`,
        type: "table",
        sourceFile: filePath,
        page: null,
        sectionPath: [...currentSections],
        text: tableLines.join("\n"),
        style: { rows: tableLines.length },
        bbox: null,
        offset: startLine,
        confidence: 1,
      });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const paraLines: string[] = [];
    const startLine = i;
    while (i < lines.length && lines[i].trim() && !/^#{1,6}\s+/.test(lines[i]) && !lines[i].trim().startsWith("|")) {
      paraLines.push(lines[i].trim());
      i++;
    }
    idx++;
    nodes.push({
      nodeId: `md_${idx}`,
      type: "paragraph",
      sourceFile: filePath,
      page: null,
      sectionPath: [...currentSections],
      text: paraLines.join(" "),
      style: {},
      bbox: null,
      offset: startLine,
      confidence: 1,
    });
  }

  return {
    format: "md",
    documentKind: "markdown",
    sourceFile: filePath,
    fileHash,
    pageCount: null,
    pageCountRendered: false,
    nodes,
    diagnostics: {
      tableCount,
      imageCount: (content.match(/!\[[^\]]*\]\([^)]+\)/g) ?? []).length,
      scannedPages: [],
      totalChars: content.length,
      warnings: [],
    },
  };
}

function parsePlainTextOrCsv(filePath: string, ext: DocumentFormat, content: string, fileHash: string): DocumentAST {
  const blocks = content.replace(/\r\n/g, "\n").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const nodes: DocumentNode[] = blocks.map((text, idx) => ({
    nodeId: `${ext}_${idx + 1}`,
    type: ext === "csv" ? "table" : "paragraph",
    sourceFile: filePath,
    page: null,
    sectionPath: [path.basename(filePath)],
    text,
    style: {},
    bbox: null,
    offset: idx,
    confidence: 1,
  }));
  return {
    format: ext,
    documentKind: ext === "csv" ? "tabular" : ext === "html" ? "html" : "plain_text",
    sourceFile: filePath,
    fileHash,
    pageCount: null,
    pageCountRendered: false,
    nodes,
    diagnostics: {
      tableCount: ext === "csv" ? 1 : 0,
      imageCount: 0,
      scannedPages: [],
      totalChars: content.length,
      warnings: [],
    },
  };
}

export interface ParseDocumentOptions {
  cacheDir?: string;
  bypassCache?: boolean;
}

export async function parseDocument(
  filePath: string,
  options: ParseDocumentOptions = {}
): Promise<DocumentAST> {
  const absPath = path.resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`Document not found: ${absPath}`);
  }
  const fileHash = await computeFileSha256(absPath);
  const cacheFile = options.cacheDir
    ? path.join(options.cacheDir, "doc-ast-cache", `${PARSER_CACHE_VERSION}-${fileHash}.json`)
    : null;

  if (cacheFile && !options.bypassCache && existsSync(cacheFile)) {
    const cached = (await readJsonWithBackup<DocumentAST>(cacheFile))?.value;
    if (cached && cached.fileHash === fileHash && Array.isArray(cached.nodes)) {
      return { ...cached, cached: true };
    }
  }

  const ext = path.extname(absPath).toLowerCase();
  let ast: DocumentAST;
  if (ext === ".pdf" || ext === ".docx" || ext === ".xlsx" || ext === ".pptx") {
    const parsed = await runDocEngineCommand<DocumentAST & { ok?: boolean; error?: string }>(["parse", absPath]);
    if (parsed.ok === false) {
      throw new Error(parsed.error ?? `Failed to parse ${absPath}`);
    }
    ast = { ...parsed, sourceFile: absPath, fileHash, cached: false };
  } else if (ext === ".md" || ext === ".markdown") {
    const content = await fs.readFile(absPath, "utf8");
    ast = parseMarkdownLocally(absPath, content, fileHash);
  } else if (ext === ".txt" || ext === ".csv" || ext === ".html" || ext === ".htm") {
    const content = await fs.readFile(absPath, "utf8");
    const fmt: DocumentFormat = ext === ".csv" ? "csv" : ext === ".html" || ext === ".htm" ? "html" : "txt";
    ast = parsePlainTextOrCsv(absPath, fmt, content, fileHash);
  } else {
    throw new Error(`Unsupported document format: ${ext}`);
  }

  if (cacheFile) {
    await atomicWriteJson(cacheFile, ast);
  }
  return ast;
}
