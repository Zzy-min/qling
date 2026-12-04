import { describe, expect, it } from "vitest";
import { buildSingleHunkPatch, parseDiffHunks } from "./diff";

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
