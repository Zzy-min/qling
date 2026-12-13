export function normalizeCommandName(value: string): string {
  return value.trim().replace(/^\/+/, "").toLowerCase();
}

// CLI/help pass code points; slash ranking historically counts UTF-16 units.
export function editDistance(left: ArrayLike<string>, right: ArrayLike<string>): number {
  if (left.length < right.length) return editDistance(right, left);
  const row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 0; i < left.length; i++) {
    let diagonal = row[0];
    row[0] = i + 1;
    for (let j = 0; j < right.length; j++) {
      const above = row[j + 1];
      row[j + 1] = Math.min(row[j] + 1, above + 1, diagonal + Number(left[i] !== right[j]));
      diagonal = above;
    }
  }
  return row[right.length];
}

export function commandSimilarity(input: string, candidate: string): number {
  const a = normalizeCommandName(input), b = normalizeCommandName(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const left = Array.from(a), right = Array.from(b);
  const distance = a.startsWith(b) || b.startsWith(a)
    ? Math.abs(left.length - right.length)
    : editDistance(left, right);
  return 1 - distance / Math.max(left.length, right.length);
}
