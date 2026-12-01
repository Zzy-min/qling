import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  digestMessagesForReview,
  executeWhitelistedReviewTool,
  runBackgroundSkillReview,
  buildSkillReviewPrompt,
} from "../../dist/agent/skill-review.js";
import { manageSkill } from "../../dist/skills/skill-manager.js";

test("digestMessagesForReview never starts kept tail on tool message", () => {
  const msgs = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "file content" },
    { role: "assistant", content: "answer 1" },
    { role: "user", content: "second question" },
  ];
  const digested = digestMessagesForReview(msgs, 3);
  assert.equal(digested[0].role, "user");
  assert.match(String(digested[0].content), /Earlier conversation digest/);
  // tail=3 would land on tool; must extend so kept slice starts on assistant
  assert.equal(digested[1].role, "assistant");
});

test("executeWhitelistedReviewTool denies non-whitelisted tools", async () => {
  const denied = await executeWhitelistedReviewTool("bash", { command: "rm -rf /" }, async () => {
    throw new Error("should not be called");
  });
  assert.equal(denied.is_error, true);
  assert.match(denied.output, /denied non-whitelisted tool/);
});

test("runBackgroundSkillReview executes skill_manage create with mocked LLM", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "qling-review-e2e-"));
  try {
    let callCount = 0;
    const outcome = await runBackgroundSkillReview({
      messages: [
        { role: "user", content: "Remember to always run tsc --noEmit before vitest." },
        { role: "assistant", content: "Got it, running tsc --noEmit first." },
      ],
      model: "test-model",
      focus: "capture typescript check workflow",
      chatCompletions: async () => {
        callCount++;
        if (callCount === 1) {
          return {
            content: "",
            tool_calls: [
              {
                id: "tc_1",
                type: "function",
                function: {
                  name: "skill_manage",
                  arguments: JSON.stringify({
                    action: "create",
                    name: "ts-precheck-workflow",
                    description: "Run tsc --noEmit before tests",
                    content: "---\nname: ts-precheck-workflow\ndescription: Run tsc --noEmit before tests\n---\n\n1. Run `tsc --noEmit` before running unit tests.\n",
                  }),
                },
              },
            ],
          };
        }
        return { content: "Saved ts-precheck-workflow.", tool_calls: [] };
      },
      toolDispatcher: async (_name, args) => {
        const res = await manageSkill(
          {
            action: args.action,
            name: args.name,
            description: args.description,
            content: args.content,
          },
          { homeDir: tmpHome },
        );
        return { is_error: !res.ok, output: res.message };
      },
    });

    assert.equal(outcome.aborted, false);
    assert.deepEqual(outcome.actions, ["create:ts-precheck-workflow"]);
    assert.ok(existsSync(join(tmpHome, ".qling", "skills", "ts-precheck-workflow", "SKILL.md")));
    assert.match(buildSkillReviewPrompt("custom focus"), /custom focus/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
