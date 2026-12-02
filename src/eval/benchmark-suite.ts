// ============================================================
// 轻灵 - v2.0 / v3.0 架构级离线基准评测套件（adapters 层）
// 确定性验证 KV-Cache 断点、AXTree 压缩率、A2A JWS 完整性、MXC 密钥剥离与 Durable 幂等重放。
// ============================================================

import { generateKeyPairSync } from "node:crypto";
import { buildAnthropicMessagesPayload } from "../providers/anthropic-messages.js";
import { projectCompactAxTree } from "../computer-use/ax-projection.js";
import {
  buildA2AAgentCard,
  signAgentCardJws,
  verifyAgentCardJws,
} from "../channels/a2a-agent-card.js";
import { buildMxcLaunchSpec } from "../guard/mxc-sandbox-adapter.js";
import { DurableEventLog } from "../session/durable-event-log.js";

export interface ArchitectureCheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ArchitectureBenchmarkReport {
  eval: "v2-architecture";
  status: "pass" | "fail";
  passed: number;
  total: number;
  metrics: {
    axCompressionRatio: number;
    anthropicBreakpoints: number;
    strippedSecretsCount: number;
  };
  checks: ArchitectureCheckResult[];
}

export function runV2ArchitectureBenchmark(): ArchitectureBenchmarkReport {
  const checks: ArchitectureCheckResult[] = [];

  // 1. Anthropic 3-breakpoint KV-Cache payload
  const payload = buildAnthropicMessagesPayload({
    model: "claude-sonnet-4-5",
    systemPrompt: "You are Qling.",
    promptCache: {
      stablePrefix: "You are Qling.",
      dynamicSuffix: "Session=eval",
      stableHash: "eval-stable-hash",
      cacheKey: "eval-cache-key",
    },
    tools: [
      {
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
    messages: [{ role: "user", content: "Inspect README.md" }],
  });
  const sysBlocks = (payload.system as Array<{ cache_control?: unknown }>) ?? [];
  const toolBlocks = (payload.tools as Array<{ cache_control?: unknown }>) ?? [];
  const msgBlocks = (payload.messages as Array<{ content?: Array<{ cache_control?: unknown }> }>) ?? [];
  const lastMsgContent = msgBlocks[msgBlocks.length - 1]?.content ?? [];
  const breakpoints =
    (sysBlocks[0]?.cache_control ? 1 : 0) +
    (toolBlocks[toolBlocks.length - 1]?.cache_control ? 1 : 0) +
    (lastMsgContent[lastMsgContent.length - 1]?.cache_control ? 1 : 0);
  checks.push({
    name: "kv_cache_anthropic_breakpoints",
    passed: breakpoints === 3,
    detail: `breakpoints=${breakpoints}`,
  });

  // 2. Compact AXTree >= 40% compression ratio on 60-element fixture
  const elements = Array.from({ length: 60 }, (_, idx) => ({
    index: idx + 1,
    role: idx % 3 === 0 ? "Button" : "Group",
    label: idx % 3 === 0 ? `Action ${idx}` : `Container ${idx}`,
    enabled: true,
    focused: idx === 0,
    bbox: { x: idx * 10, y: 20, width: 100, height: 32 },
    center: { x: idx * 10 + 50, y: 36 },
  }));
  const rawBytes = Buffer.byteLength(JSON.stringify(elements), "utf8");
  const compact = projectCompactAxTree(elements, { maxItems: 60 });
  const compactBytes = Buffer.byteLength(compact, "utf8");
  const axCompressionRatio = Math.round((1 - compactBytes / rawBytes) * 1000) / 1000;
  checks.push({
    name: "ax_tree_compression",
    passed: axCompressionRatio >= 0.4,
    detail: `ratio=${axCompressionRatio} (${rawBytes} -> ${compactBytes} bytes)`,
  });

  // 3. A2A Ed25519 JWS integrity
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const card = buildA2AAgentCard({ url: "http://127.0.0.1:9998" });
  const jws = signAgentCardJws(card, {
    alg: "EdDSA",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  const ok = verifyAgentCardJws(jws, {
    alg: "EdDSA",
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  });
  const [h, , s] = jws.split(".");
  const tampered = verifyAgentCardJws(
    `${h}.${Buffer.from(JSON.stringify({ ...card, name: "Tampered" })).toString("base64url")}.${s}`,
    {
      alg: "EdDSA",
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    }
  );
  checks.push({
    name: "a2a_jws_integrity",
    passed: ok.valid && !tampered.valid,
    detail: `valid=${ok.valid}, tamperBlocked=${!tampered.valid}`,
  });

  // 4. MXC secret stripping + proxy injection
  const launchSpec = buildMxcLaunchSpec({
    mode: "mxc-session",
    workspaceDir: ".",
    command: "node",
    args: ["-v"],
    egressProxyUrl: "http://127.0.0.1:41234",
    env: {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "secret-ant",
      OPENAI_API_KEY: "secret-oai",
      GITHUB_TOKEN: "secret-gh",
    },
  });
  const mxcOk =
    launchSpec.strippedEnvKeys.length === 3 &&
    launchSpec.env.ANTHROPIC_API_KEY === undefined &&
    launchSpec.env.HTTP_PROXY === "http://127.0.0.1:41234";
  checks.push({
    name: "mxc_secret_isolation",
    passed: mxcOk,
    detail: `stripped=${launchSpec.strippedEnvKeys.length}`,
  });

  // 5. DurableEventLog idempotency + cursor replay
  const durable = new DurableEventLog(":memory:");
  let durableOk = false;
  try {
    durable.startRun("eval-run", "eval-sess");
    const a = durable.appendEvent("eval-run", "step", { n: 1 }, { idempotencyKey: "k1" });
    const b = durable.appendEvent("eval-run", "step", { n: 1 }, { idempotencyKey: "k1" });
    durable.appendEvent("eval-run", "step", { n: 2 });
    const resumed = durable.resumeRun("eval-run", 1);
    durableOk = !a.deduplicated && b.deduplicated && resumed.events.length === 1 && resumed.events[0].seq === 2;
  } finally {
    durable.close();
  }
  checks.push({
    name: "durable_event_idempotency",
    passed: durableOk,
    detail: `ok=${durableOk}`,
  });

  const passed = checks.filter((c) => c.passed).length;
  return {
    eval: "v2-architecture",
    status: passed === checks.length ? "pass" : "fail",
    passed,
    total: checks.length,
    metrics: {
      axCompressionRatio,
      anthropicBreakpoints: breakpoints,
      strippedSecretsCount: launchSpec.strippedEnvKeys.length,
    },
    checks,
  };
}
