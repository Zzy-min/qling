import stringWidth from "string-width";

export const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function* graphemes(value: string): Generator<string> {
  if (/^[\x20-\x7e]*$/.test(value)) yield* value;
  else for (const part of segmenter.segment(value)) yield part.segment;
}

export function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "");
}

export function visibleWidth(value: string): number {
  return stringWidth(stripAnsi(value));
}

export function padVisible(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - visibleWidth(value)));
}

export function truncateVisible(value: string, width: number): string {
  if (width <= 0) return "";
  const plain = stripAnsi(value);
  if (stringWidth(plain) <= width) return value;
  let remaining = width - 1;
  let offset = 0;
  for (const glyph of graphemes(plain)) {
    remaining -= stringWidth(glyph);
    if (remaining < 0) break;
    offset += glyph.length;
  }
  return plain.slice(0, offset) + "…";
}

// Cursor offsets are UTF-16 indices; rendered positions are terminal cells.
export function wrapCells(value: string, width: number, cursorIndex = -1) {
  const limit = Math.max(1, Math.floor(width));
  const lines = [""];
  let cursorRow = 0, cursorCol = 0, column = 0, offset = 0;
  for (const glyph of graphemes(value)) {
    if (offset <= cursorIndex && cursorIndex < offset + glyph.length) {
      cursorRow = lines.length - 1;
      cursorCol = column;
    }
    offset += glyph.length;
    const newline = glyph === "\n" || glyph === "\r\n";
    const cells = newline ? 0 : stringWidth(glyph);
    if (newline || (column && cells && column + cells > limit)) {
      lines.push("");
      column = 0;
    }
    if (!newline) lines[lines.length - 1] += glyph;
    column += cells;
  }
  if (cursorIndex === offset) {
    cursorRow = lines.length - 1;
    cursorCol = column;
  }
  return { lines, cursorRow, cursorCol };
}

// Both clipboard and inverse video use the same half-open cell range.
export function selectCells(value: string, start: number, end: number, highlight = false): string {
  if (end <= start) return highlight ? value : "";
  let column = 0, inverse = false, output = "";
  for (const part of value.split(/(\x1b\[[0-?]*[ -\/]*[@-~])/g)) {
    if (part.startsWith("\x1b[")) {
      if (highlight) output += part + (inverse ? "\x1b[7m" : "");
      continue;
    }
    for (const glyph of graphemes(part)) {
      const next = column + stringWidth(glyph);
      const selected = next > start && column < end;
      if (highlight && selected !== inverse) {
        output += selected ? "\x1b[7m" : "\x1b[27m";
        inverse = selected;
      }
      if (highlight || selected) output += glyph;
      column = next;
      if (!highlight && column >= end) return output;
    }
  }
  return output + (inverse ? "\x1b[27m" : "");
}
