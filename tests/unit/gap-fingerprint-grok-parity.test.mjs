import test from "node:test";
import assert from "node:assert/strict";

import { gapFingerprint, normalizeGapReason } from "../../dist/session/goal-controller.js";

/**
 * 与 Grok Build `goal_classifier.rs::gap_fingerprint` 对齐的**排序去重**语义。
 *
 * 源码：https://github.com/xai-org/grok-build
 * `crates/codegen/xai-grok-shell/src/session/goal_classifier.rs`
 *
 * Grok 的做法：先 `normalize_scratch_paths`（把 /tmp/、/var/folders/ 等临时路径
 * 替换成 `<scratch>`，因为里面嵌了每次尝试的 id），再抽 token、`sort` + `dedup`、
 * 用 `\n` 拼接。关键洞察是注释里那句：
 *
 *   "Leaving them in makes an identical gap fingerprint different every attempt,
 *    so the stall guard never fires."
 *
 * 也就是说：指纹不稳定 = 停滞守卫永远不触发。排序去重解决的是同一组证据
 * 换了顺序/重复出现的情况；临时路径归一化解决的是每次尝试 id 不同。
 */

test("evidence order does not change the fingerprint", () => {
  const a = "TypeError in auth.ts; TypeError in db.ts";
  const b = "TypeError in db.ts; TypeError in auth.ts";
  assert.equal(gapFingerprint(a), gapFingerprint(b));
});

test("duplicate evidence does not change the fingerprint", () => {
  assert.equal(
    gapFingerprint("TypeError in auth.ts"),
    gapFingerprint("TypeError in auth.ts; TypeError in auth.ts")
  );
});

test("Chinese separators are treated the same as ASCII ones", () => {
  assert.equal(
    gapFingerprint("缺少依赖 A，缺少依赖 B"),
    gapFingerprint("缺少依赖 B，缺少依赖 A")
  );
  assert.equal(
    gapFingerprint("缺少依赖 A、缺少依赖 B"),
    gapFingerprint("缺少依赖 B、缺少依赖 A")
  );
});

test("genuinely different gaps stay different", () => {
  assert.notEqual(
    gapFingerprint("TypeError in auth.ts"),
    gapFingerprint("TypeError in db.ts")
  );
  assert.notEqual(
    gapFingerprint("缺少依赖 jest"),
    gapFingerprint("权限不足")
  );
});

test("per-attempt scratch path ids collapse", () => {
  // 对应 Grok 的 normalize_scratch_paths：临时目录里嵌了 attempt id。
  assert.equal(
    gapFingerprint("test failed at /tmp/attempt-1234/foo.test.ts"),
    gapFingerprint("test failed at /tmp/attempt-9876/foo.test.ts")
  );
  assert.equal(
    gapFingerprint("C:\\Users\\x\\AppData\\Local\\Temp\\run-42\\a.test.ts failed"),
    gapFingerprint("C:\\Users\\x\\AppData\\Local\\Temp\\run-99\\a.test.ts failed")
  );
});

test("line and column numbers collapse", () => {
  assert.equal(
    gapFingerprint("auth.ts:12:5 boom"),
    gapFingerprint("auth.ts:88:2 boom")
  );
});

test("normalizeGapReason still strips line numbers, digits and whitespace", () => {
  assert.equal(normalizeGapReason("Fail at line 42:7"), normalizeGapReason("Fail at line 99:3"));
  assert.equal(normalizeGapReason("  A   B  "), "ab");
});
