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
