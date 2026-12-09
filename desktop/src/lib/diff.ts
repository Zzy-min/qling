export interface DiffLine {
  kind: "hunk" | "add" | "del" | "ctx";
  text: string;
  oldLine?: number | null;
  newLine?: number | null;
  isMeta?: boolean;
}

export interface DiffHunk {
  index: number;
  header: string;
  rawLines: string[];
  lines: DiffLine[];
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseUnifiedDiff(diffText: string): DiffLine[] {
  if (!diffText) return [];
  const lines = diffText.replace(/\r?\n$/, "").split(/\r?\n/);
  const result: DiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      inHunk = true;
      result.push({ kind: "hunk", text: line, oldLine: null, newLine: null, isMeta: false });
      continue;
    }

    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("---") ||
      line.startsWith("+++")
    ) {
      inHunk = false;
      result.push({ kind: "hunk", text: line, oldLine: null, newLine: null, isMeta: true });
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("+")) {
        result.push({ kind: "add", text: line, oldLine: null, newLine: null });
      } else if (line.startsWith("-")) {
        result.push({ kind: "del", text: line, oldLine: null, newLine: null });
      } else {
        result.push({ kind: "ctx", text: line, oldLine: null, newLine: null });
      }
      continue;
    }

    if (line.startsWith("+")) {
      result.push({ kind: "add", text: line, oldLine: null, newLine: newNum });
      newNum += 1;
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", text: line, oldLine: oldNum, newLine: null });
      oldNum += 1;
    } else if (line.startsWith("\\")) {
      result.push({ kind: "ctx", text: line, oldLine: null, newLine: null, isMeta: true });
    } else {
      result.push({ kind: "ctx", text: line, oldLine: oldNum, newLine: newNum });
      oldNum += 1;
      newNum += 1;
    }
  }
  return result;
}

export function parseDiffHunks(diffText: string): DiffHunk[] {
  if (!diffText) return [];
  // Strip trailing newline before splitting so an empty trailing element never corrupts rawLines.
  const lines = diffText.replace(/\r?\n$/, "").split(/\r?\n/);
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNum = 0;
  let newNum = 0;

  for (const line of lines) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      if (current) hunks.push(current);
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      current = {
        index: hunks.length,
        header: line,
        rawLines: [],
        lines: [{ kind: "hunk", text: line, oldLine: null, newLine: null, isMeta: false }],
      };
      continue;
    }
    if (!current) continue;
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      hunks.push(current);
      current = null;
      continue;
    }
    current.rawLines.push(line);
    if (line.startsWith("+")) {
      current.lines.push({ kind: "add", text: line, oldLine: null, newLine: newNum });
      newNum += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({ kind: "del", text: line, oldLine: oldNum, newLine: null });
      oldNum += 1;
    } else if (line.startsWith("\\")) {
      current.lines.push({ kind: "ctx", text: line, oldLine: null, newLine: null, isMeta: true });
    } else {
      current.lines.push({ kind: "ctx", text: line, oldLine: oldNum, newLine: newNum });
      oldNum += 1;
      newNum += 1;
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

export interface DiffSideCell {
  kind: "add" | "del" | "ctx";
  text: string;
  line: number | null;
}

export type DiffSideRow =
  | { kind: "hunk"; text: string; oldLine: null; newLine: null }
  | { kind: "meta"; text: string; oldLine: null; newLine: null }
  | { kind: "pair"; left: DiffSideCell | null; right: DiffSideCell | null };

function cellOf(line: DiffLine, side: "left" | "right"): DiffSideCell {
  return {
    kind: line.kind === "hunk" ? "ctx" : line.kind,
    text: line.text,
    line: side === "left" ? (line.oldLine ?? null) : (line.newLine ?? null),
  };
}

/**
 * Re-layout unified diff lines into side-by-side rows.
 *
 * Consecutive removal/addition runs are paired index by index (left = old, right = new), so a
 * replacement shows the two versions on the same row; a pure insertion or deletion leaves the other
 * side empty. Anything outside a change run (context, hunk header, `diff --git` metadata) becomes one
 * full-width row that both columns share.
 */
export function buildSideBySideRows(lines: DiffLine[]): DiffSideRow[] {
  const rows: DiffSideRow[] = [];
  let changeRun: DiffLine[] = [];

  const flush = () => {
    if (changeRun.length === 0) return;
    const dels = changeRun.filter((l) => l.kind === "del");
    const adds = changeRun.filter((l) => l.kind === "add");
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i += 1) {
      const del = dels[i];
      const add = adds[i];
      rows.push({
        kind: "pair",
        left: del ? cellOf(del, "left") : null,
        right: add ? cellOf(add, "right") : null,
      });
    }
    changeRun = [];
  };

  for (const line of lines) {
    if (line.kind === "add" || line.kind === "del") {
      changeRun.push(line);
      continue;
    }
    flush();
    if (line.kind === "hunk") {
      rows.push({ kind: line.isMeta ? "meta" : "hunk", text: line.text, oldLine: null, newLine: null });
    } else {
      rows.push({ kind: "pair", left: cellOf(line, "left"), right: cellOf(line, "right") });
    }
  }
  flush();
  return rows;
}

function hunkLineRange(hunk: DiffHunk): { start: number; end: number } | null {
  const numbers = hunk.lines
    .map((line) => line.newLine ?? line.oldLine ?? null)
    .filter((n): n is number => typeof n === "number");
  if (numbers.length === 0) return null;
  return { start: Math.min(...numbers), end: Math.max(...numbers) };
}

/** Markdown snippet used by the inspector's "批注并追问" action: file + line range + the hunk body. */
export function buildHunkAnnotationMarkdown(filePath: string, hunk: DiffHunk): string {
  const LF = String.fromCharCode(10);
  const BT = String.fromCharCode(96);
  const relativePath = filePath.replace(/[\\]/g, "/");
  const range = hunkLineRange(hunk);
  const rangeText = range ? `第 ${range.start}-${range.end} 行` : "行号未知";
  const body = [hunk.header, ...hunk.rawLines].join(LF);
  const fence = BT + BT + BT;
  return [
    "请评审下面这段改动，指出风险并直接给出修改：",
    "",
    "文件：" + BT + relativePath + BT + `（${rangeText}，第 ${hunk.index + 1} 个 hunk）`,
    fence + "diff",
    body,
    fence,
    "",
  ].join(LF);
}

function assertSafeDiffRelativePath(filePath: string): string {
  const cleaned = String(filePath ?? "").trim().replace(/\\/g, "/");
  if (
    !cleaned ||
    cleaned.includes("\0") ||
    cleaned.startsWith("/") ||
    /^[A-Za-z]:/.test(cleaned) ||
    cleaned.split("/").some((seg) => seg === "..")
  ) {
    throw new Error(`Invalid diff target path: ${filePath}`);
  }
  return cleaned;
}

export function buildSingleHunkPatch(filePath: string, hunk: DiffHunk): string {
  const safePath = assertSafeDiffRelativePath(filePath);
  if (!hunk || !HUNK_HEADER_RE.test(hunk.header)) {
    throw new Error("Invalid diff hunk header");
  }
  const cleanBody = hunk.rawLines.filter((line) => line !== "");
  const headerLines = [
    `diff --git a/${safePath} b/${safePath}`,
    `--- a/${safePath}`,
    `+++ b/${safePath}`,
    hunk.header,
    ...cleanBody,
  ];
  return `${headerLines.join("\n")}\n`;
}
