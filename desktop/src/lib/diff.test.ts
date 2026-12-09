import { describe, expect, it } from "vitest";
import {
  buildHunkAnnotationMarkdown,
  buildSideBySideRows,
  buildSingleHunkPatch,
  parseDiffHunks,
  parseUnifiedDiff,
} from "./diff";

describe("Desktop Diff Single-Hunk Invariant (I8)", () => {
  it("strips trailing newline and produces valid single-hunk git patches without .. traversal", () => {
    const sample = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
      "",
    ].join("\n");

    const hunks = parseDiffHunks(sample);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.rawLines).toEqual([
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
    ]);

    const patch = buildSingleHunkPatch("src/a.ts", hunks[0]!);
    expect(patch.match(/^@@ /gm)?.length).toBe(1);
    expect(patch.endsWith(" const c = 4;\n")).toBe(true);
    expect(() => buildSingleHunkPatch("../secret.txt", hunks[0]!)).toThrow();
    expect(() => buildSingleHunkPatch("a/../../b", hunks[0]!)).toThrow();
  });
});

describe("Side-by-side diff layout", () => {
  it("pairs a replacement run row-by-row and keeps context shared", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const d = 4;",
      " const c = 5;",
    ].join("\n");

    const rows = buildSideBySideRows(parseUnifiedDiff(diff));
    // diff --git / --- / +++ all render as full-width metadata rows before the first hunk.
    expect(rows.slice(0, 3).every((row) => row.kind === "meta")).toBe(true);
    expect(rows[3]).toMatchObject({ kind: "hunk", text: "@@ -1,3 +1,4 @@" });

    const context = rows[4]!;
    expect(context.kind).toBe("pair");
    if (context.kind !== "pair") throw new Error("expected pair");
    expect(context.left).toEqual({ kind: "ctx", text: " const a = 1;", line: 1 });
    expect(context.right).toEqual({ kind: "ctx", text: " const a = 1;", line: 1 });

    const replacement = rows[5]!;
    if (replacement.kind !== "pair") throw new Error("expected pair");
    expect(replacement.left).toEqual({ kind: "del", text: "-const b = 2;", line: 2 });
    expect(replacement.right).toEqual({ kind: "add", text: "+const b = 3;", line: 2 });

    const pureAdd = rows[6]!;
    if (pureAdd.kind !== "pair") throw new Error("expected pair");
    expect(pureAdd.left).toBeNull();
    expect(pureAdd.right).toEqual({ kind: "add", text: "+const d = 4;", line: 3 });
    expect(rows).toHaveLength(8);
  });

  it("returns no rows for an empty diff", () => {
    expect(buildSideBySideRows([])).toEqual([]);
  });
});

describe("Hunk annotation snippet", () => {
  it("includes the path, the new line range and the hunk body", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -4,2 +4,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const d = 4;",
    ].join("\n");

    const hunk = parseDiffHunks(diff)[0]!;
    const snippet = buildHunkAnnotationMarkdown("src" + String.fromCharCode(92) + "a.ts", hunk);
    expect(snippet).toContain("文件：`src/a.ts`");
    expect(snippet).toContain("第 4-6 行");
    expect(snippet).toContain("第 1 个 hunk");
    expect(snippet).toContain("```diff");
    expect(snippet).toContain("+const d = 4;");
    expect(snippet.endsWith("\n")).toBe(true);
  });
});
