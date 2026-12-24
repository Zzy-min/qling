import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runVisionAnalyze } from "../../dist/tools/vision-analyze.js";
import { resolveModelRetryPolicy } from "../../dist/providers/model-retry.js";
import { resolveTemporalTierSelection } from "../../dist/providers/resolve-llm.js";
import { inferModelTier, resolveModelCapabilities } from "../../dist/providers/presets.js";
import {
  applyLlmSessionForHost,
  sanitizeMessagesForModelHandoff,
} from "../../dist/agent/provider-session-controller.js";
import { WriteAheadLog } from "../../dist/memory/wal.js";
import { MemoryCardIndex } from "../../dist/memory/memory-card-index.js";

test("W10.2 P0: vision_analyze blocks unsafe image_url protocols and SSRF targets", async () => {
  const env = {
    QLING_VISION_PROVIDER: "deepseek",
    QLING_VISION_MODEL: "deepseek-flash",
    QLING_VISION_ENDPOINT: "https://api.deepseek.com/chat/completions",
    DEEPSEEK_API_KEY: "sk-test-vision",
  };
  let postCalled = 0;
  const postImpl = async () => {
    postCalled++;
    return { data: { choices: [{ message: { content: "ok" } }] } };
  };

  for (const badUrl of [
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "http://127.0.0.1/internal.png",
    "http://169.254.169.254/latest/meta-data/",
    "not a valid url",
  ]) {
    const res = await runVisionAnalyze(
      { image_url: badUrl, prompt: "describe" },
      { env, postImpl, disableCache: true },
    );
    assert.equal(res.is_error, true, `expected error for ${badUrl}`);
  }
  assert.equal(postCalled, 0);
});

test("W10.2 P0: vision_analyze never sends active apiKey to an untrusted fallback endpoint", async () => {
  const env = {
    QLING_VISION_PROVIDER: "deepseek",
    QLING_VISION_MODEL: "deepseek-flash",
    QLING_VISION_ENDPOINT: "https://api.deepseek.com/chat/completions",
    DEEPSEEK_API_KEY: "sk-vision-key",
    QLING_LLM_PROVIDER: "openai",
    QLING_LLM_MODEL: "gpt-4o",
    QLING_LLM_ENDPOINT: "https://untrusted-proxy.invalid/v1",
    QLING_LLM_API_KEY: "sk-secret-active-key",
  };
  const calls = [];
  const postImpl = async (url, _body, cfg) => {
    calls.push({ url, auth: cfg?.headers?.Authorization });
    const err = new Error("ECONNRESET");
    err.code = "ECONNRESET";
    throw err;
  };
  const res = await runVisionAnalyze(
    { image_url: "https://example.com/a.png", prompt: "describe" },
    {
      env,
      postImpl,
      disableCache: true,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  );
  assert.equal(res.is_error, true);
  assert.ok(calls.every((c) => !String(c.url).includes("untrusted-proxy.invalid")));
  assert.ok(calls.every((c) => c.auth !== "Bearer sk-secret-active-key"));
});

test("W10.2 P1: QLING_LLM_FALLBACK_MODEL and QLING_LLM_FAST_MODEL are consumed at runtime", () => {
  const policy = resolveModelRetryPolicy({
    QLING_LLM_PROVIDER: "deepseek",
    QLING_LLM_FALLBACK_MODEL: "deepseek::deepseek-chat",
  });
  assert.deepEqual(policy.fallbackModels, ["deepseek-chat"]);

  const crossProviderFallback = resolveModelRetryPolicy({
    QLING_LLM_PROVIDER: "deepseek",
    QLING_LLM_FALLBACK_MODEL: "anthropic::claude-sonnet-4",
  });
  assert.deepEqual(crossProviderFallback.fallbackModels, []);

  const tier = resolveTemporalTierSelection(
    {
      primaryModel: "deepseek-reasoner",
      env: { QLING_LLM_PROVIDER: "deepseek", QLING_LLM_FAST_MODEL: "deepseek::deepseek-flash" },
    },
    { turnIndex: 1, hasMutations: false },
  );
  assert.equal(tier.tier, "explorer");
  assert.equal(tier.model, "deepseek-flash");
});

test("W10.2 P1: capability inference handles o3-mini and non-tool reasoning models", () => {
  assert.equal(inferModelTier("o3-mini"), "fast");
  assert.equal(inferModelTier("o3"), "reasoning");
  assert.equal(resolveModelCapabilities("openai", "o3-mini").reasoning, true);
  assert.equal(resolveModelCapabilities("deepseek", "deepseek-reasoner").tools, false);
  assert.equal(resolveModelCapabilities("deepseek", "deepseek-chat").tools, true);
});

test("W10.2 P1: handoff prunes orphaned tool messages on force and preserves messages if reconfigure throws", () => {
  const msgs = [
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "orphan-1", content: "stale" },
    { role: "assistant", content: "ok", reasoning_content: "trace" },
  ];
  const changed = sanitizeMessagesForModelHandoff(msgs, "mimo", "mimo", { force: true });
  assert.equal(changed, 2);
  assert.equal(msgs.some((m) => m.tool_call_id === "orphan-1"), false);
  assert.equal(msgs.find((m) => m.role === "assistant")?.reasoning_content, undefined);

  const hostMsgs = [{ role: "assistant", content: "keep", reasoning_content: "keep-trace" }];
  const host = {
    runtimeRootDir: tmpdir(),
    config: {
      provider: "deepseek",
      endpoint: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "sk-old",
      tools: [],
    },
    llmSources: { provider: "env", endpoint: "env", model: "env", apiKey: "env", endpointTrusted: true },
    messages: hostMsgs,
    stickyModel: "deepseek-reasoner",
    lockedTemporalTier: "flagship",
    llmClient: {
      reconfigure() {
        throw new Error("boom");
      },
    },
    verifier: null,
  };
  assert.throws(
    () =>
      applyLlmSessionForHost(
        host,
        { refreshCompactor() {}, configureCompactorSummarizer() {} },
        { provider: "anthropic", endpoint: "https://api.anthropic.com", model: "claude-sonnet-4", apiKey: "sk-new" },
      ),
    /boom/,
  );
  assert.equal(host.config.provider, "deepseek");
  assert.equal(host.config.model, "deepseek-chat");
  assert.equal(host.messages[0].reasoning_content, "keep-trace");
  assert.equal(host.stickyModel, "deepseek-reasoner");
});

test("W10.2 Perf: WAL truncates atomically and MemoryCardIndex works without FTS5 writes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "qling-w10-perf-"));
  let idx = null;
  try {
    const wal = new WriteAheadLog(dir);
    await wal.init();
    await wal.append("add", { id: "m1" });
    await wal.checkpoint({ count: 1 });
    await wal.append("add", { id: "m2" });
    const files = await readdir(dir);
    assert.ok(!files.some((f) => f.endsWith(".tmp")));
    const remaining = await wal.readEntries(0);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].data.id, "m2");

    idx = new MemoryCardIndex({ memoryDir: path.join(dir, "cards") });
    await idx.init();
    idx.upsert({
      id: "c1",
      kind: "fact",
      scope: "workspace",
      content: "Qling uses strict dependency layers",
      sourceEventIds: ["e1"],
      confidence: 0.9,
      importance: 0.8,
      sensitivity: "normal",
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    });
    const hits = idx.search("strict dependency layers", { scopes: ["workspace"] });
    assert.equal(hits.length, 1);
    assert.equal(idx.remove("c1"), true);
    idx.close();
    idx = null;
  } finally {
    idx?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
