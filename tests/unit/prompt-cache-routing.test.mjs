import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { assembleStructuredSystemPrompt } from "../../dist/agent/system-prompt.js";
import { buildDefaultRegistry } from "../../dist/pipeline/sections.js";
import { responsesPayload } from "../../dist/providers/responses.js";
import { applyPromptCacheToPayload } from "../../dist/providers/llm-client.js";
import { extractProviderUsage, resolveRoundTokenUsage } from "../../dist/token-usage.js";
import { ContextCompactor } from "../../dist/context-compactor.js";

describe("Batch 1: KV-Cache & Unit Economics", () => {
  it("keeps stableHash invariant across dynamic memory updates and honors fileStateDir", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cache-prompt-"));
    const stateDir = path.join(tmpRoot, "state");
    await fs.mkdir(path.join(stateDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(stateDir, "memory", "user-rules.md"), "Always run strict tests.\n", "utf8");

    try {
      let memoryCall = 0;
      const memoryStore = {
        async getRelevant() {
          memoryCall += 1;
          return [{ source: "mem", content: `volatile turn memory #${memoryCall}` }];
        },
        getAlwaysVisibleMemoryCards() {
          return [];
        },
      };

      const res1 = await assembleStructuredSystemPrompt({
        baseSystemPrompt: "You are Qling.",
        sectionRegistry: buildDefaultRegistry([]),
        memoryStore,
        messages: [{ role: "user", content: "turn 1" }],
        fileStateDir: stateDir,
        runtimeRootDir: tmpRoot,
      });
      const res2 = await assembleStructuredSystemPrompt({
        baseSystemPrompt: "You are Qling.",
        sectionRegistry: buildDefaultRegistry([]),
        memoryStore,
        messages: [{ role: "user", content: "turn 2" }],
        fileStateDir: stateDir,
        runtimeRootDir: tmpRoot,
      });

      assert.equal(res1.promptCache.stableHash, res2.promptCache.stableHash);
      assert.equal(res1.promptCache.cacheKey, res2.promptCache.cacheKey);
      assert.match(res1.promptCache.stablePrefix, /Always run strict tests/);
      assert.match(res1.promptCache.dynamicSuffix ?? "", /volatile turn memory #1/);
      assert.match(res2.promptCache.dynamicSuffix ?? "", /volatile turn memory #2/);
      assert.notEqual(res1.promptCache.dynamicSuffix, res2.promptCache.dynamicSuffix);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits prompt_cache_key in responsesPayload only when promptCache is provided", () => {
    const base = {
      model: "gpt-5",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    };
    const withoutCache = responsesPayload(base);
    assert.equal("prompt_cache_key" in withoutCache, false);

    const withCache = responsesPayload({
      ...base,
      promptCache: {
        stablePrefix: "sys",
        stableHash: "abcdef0123456789abcdef0123456789",
        cacheKey: "qling:sys:abcdef0123456789",
      },
    });
    assert.equal(withCache.prompt_cache_key, "qling:sys:abcdef0123456789");
  });

  it("applies Anthropic cache_control blocks cleanly without mutating non-Anthropic providers", () => {
    const originalTools = [
      { type: "function", function: { name: "read", description: "read", parameters: {} } },
      { type: "function", function: { name: "bash", description: "bash", parameters: {} } },
    ];
    const basePayload = {
      model: "claude-3-7-sonnet",
      messages: [
        { role: "system", content: "stable\ndynamic" },
        { role: "user", content: "hello" },
      ],
      tools: originalTools,
    };
    const promptCache = {
      stablePrefix: "stable",
      dynamicSuffix: "dynamic",
      stableHash: "1234567890abcdef",
    };

    const anthropicPayload = applyPromptCacheToPayload(basePayload, promptCache, {
      provider: "anthropic",
      model: "claude-3-7-sonnet",
    });
    assert.deepEqual(anthropicPayload.messages[0].content, [
      { type: "text", text: "stable", cache_control: { type: "ephemeral" } },
      { type: "text", text: "dynamic" },
    ]);
    assert.equal("cache_control" in anthropicPayload.tools[0], false);
    assert.deepEqual(anthropicPayload.tools[1].cache_control, { type: "ephemeral" });
    assert.equal("cache_control" in originalTools[1], false);

    const openaiPayload = applyPromptCacheToPayload(basePayload, promptCache, {
      provider: "openai",
      model: "gpt-4o",
    });
    assert.equal(openaiPayload.messages[0].content, "stable\ndynamic");
  });

  it("normalizes Anthropic, OpenAI, and DeepSeek cache token usage", () => {
    const anthropic = resolveRoundTokenUsage(
      extractProviderUsage({
        usage: {
          input_tokens: 200,
          output_tokens: 50,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 100,
        },
      })
    );
    assert.equal(anthropic.cacheReadTokens, 800);
    assert.equal(anthropic.cacheCreationTokens, 100);
    assert.ok(Math.abs(anthropic.cacheHitRate - 800 / 1100) < 1e-6);

    const openai = resolveRoundTokenUsage(
      extractProviderUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 600 },
        },
      })
    );
    assert.equal(openai.cacheReadTokens, 600);
    assert.equal(openai.cacheHitRate, 0.6);

    const deepseek = resolveRoundTokenUsage(
      extractProviderUsage({
        usage: {
          prompt_tokens: 500,
          completion_tokens: 50,
          prompt_cache_hit_tokens: 500,
        },
      })
    );
    assert.equal(deepseek.cacheReadTokens, 500);
    assert.equal(deepseek.cacheHitRate, 1);
  });

  it("forwards promptCache to ContextCompactor summarizer", async () => {
    let seenCacheKey = null;
    const compactor = new ContextCompactor(10, "test-model", {
      minSummaryChars: 20,
      summarizer: async (input) => {
        seenCacheKey = input.promptCache?.cacheKey ?? null;
        return "Summary: preserved state and constraints for testing.";
      },
    });
    compactor.setPromptCache({
      stablePrefix: "You are Qling.",
      stableHash: "deadbeef00112233",
      cacheKey: "qling:sys:deadbeef00112233",
    });

    const result = await compactor.compactDetailed([
      { role: "user", content: "Step 1 ".repeat(40) },
      { role: "assistant", content: "Step 2 ".repeat(40) },
      { role: "user", content: "Step 3 ".repeat(40) },
      { role: "assistant", content: "Step 4 ".repeat(40) },
      { role: "user", content: "Latest user message" },
    ], 1);

    assert.equal(result.status, "compacted");
    assert.equal(seenCacheKey, "qling:sys:deadbeef00112233");
  });
});
