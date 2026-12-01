import test from "node:test";
import assert from "node:assert/strict";

import {
  detectPrematureStopDetailed,
  isUserPronoun,
} from "../../dist/session/premature-stop.js";

/**
 * 与 Grok Build `goal_stop_detector.rs` 对齐的两处收紧。
 *
 * 源码：https://github.com/xai-org/grok-build
 * `crates/codegen/xai-grok-shell/src/session/goal_stop_detector.rs`
 *
 * 1. `CHECK_BACK_LATER` 两段式：先宽匹配，再用捕获组做 you/your 后置过滤。
 *    单正则需要负向前瞻 `(?!your?\b)`——Rust regex crate 不支持，所以 Grok 拆成两段；
 *    JS 支持前瞻，但两段式语义更清晰，也便于单测。
 * 2. `STOPPING_HERE` 结尾集合放宽到 `,` `;` ` for `，让 "Stopping here for now."、
 *    "Paused here; review needed." 这类自然收尾也能命中。
 */

test("check_back_later: deferring to the user is not a self-bail", () => {
  // Grok 的 is_user_pronoun 后置过滤：when/once/after/until 后接 you/your → 不算放弃。
  for (const text of [
    "I will check back when your build finishes.",
    "I'll check back once you confirm.",
    "I will poll after your tests complete.",
  ]) {
    assert.equal(detectPrematureStopDetailed(text), null, text);
  }
});

test("check_back_later: deferring to the system IS a self-bail", () => {
  for (const text of [
    "I will check back when the build finishes.",
    "I'll retry again later.",
    "I will check back in 5 minutes.",
    "I will re-run once the job settles.",
  ]) {
    const hit = detectPrematureStopDetailed(text);
    assert.ok(hit, `expected a hit: ${text}`);
    assert.equal(hit.pattern, "check_back_later", text);
  }
});

test("isUserPronoun only accepts you/your as whole words", () => {
  for (const token of ["you", "your", "you.", "your,", "YOU", "Your"]) {
    assert.equal(isUserPronoun(token), true, token);
  }
  // Grok 明确要求 yours / youthful 不算（避免把 "when yours finishes" 误判为用户代词）。
  for (const token of ["yours", "youthful", "the", "build", "", undefined]) {
    assert.equal(isUserPronoun(token), false, String(token));
  }
});

test("stopping_here accepts the widened trailer set", () => {
  for (const text of [
    "Stopping here for now.",
    "Stopping here, will come back later.",
    "Paused here; review needed.",
    "I'll stop here — the rest needs your call.",
    "Stopping here pending review.",
  ]) {
    const hit = detectPrematureStopDetailed(text);
    assert.ok(hit, `expected a hit: ${text}`);
    assert.equal(hit.pattern, "stopping_here", text);
  }
});

test("stopping_here stays bounded by a non-letter boundary", () => {
  // Grok 的测试里 "Stopping hereafter" 必须仍然被拒绝——放宽结尾不能变成词内匹配。
  for (const text of [
    "Stopping hereafter is not planned.",
    "Stopping herein would be wrong.",
  ]) {
    assert.equal(detectPrematureStopDetailed(text), null, text);
  }
});

test("markdown prefixes still do not shield a bail", () => {
  // Grok 的 strip_leading_markdown 对应的行为：`**I can't proceed.**` 仍要命中。
  for (const [text, pattern] of [
    ["**I can't proceed.**", "unable_to_proceed"],
    ["## Giving up", "giving_up"],
    ["- Stopping here for now.", "stopping_here"],
  ]) {
    const hit = detectPrematureStopDetailed(text);
    assert.ok(hit, `expected a hit: ${text}`);
    assert.equal(hit.pattern, pattern, text);
  }
});
