export interface DiffLine {
  kind: "hunk" | "add" | "del" | "ctx";
  text: string;
  oldLine?: number | null;
  newLine?: number | null;
  isMeta?: boolean;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseUnifiedDiff(diffText: string): DiffLine[] {
  if (!diffText) return [];
  const lines = diffText.split(/\r?\n/);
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
