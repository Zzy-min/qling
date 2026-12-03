// ============================================================
// 轻灵 — 持久化 GUI Worker（stdio NDJSON，零冷启动开销）
// 保持单个预热 AgentLoop 会话，支持 reset / step(多模态图像) / shutdown。
// ============================================================

import { createInterface } from "node:readline";
import type { AgentLoop } from "../agent-loop.js";
import { loadImageAsDataUrl } from "../providers/multimodal.js";
import type { MessageImageAttachment } from "../types.js";

export interface GuiWorkerImageInput {
  path?: string;
  dataUrl?: string;
  detail?: "low" | "high" | "auto";
}

export interface GuiWorkerRequest {
  id?: string;
  op: "reset" | "step" | "shutdown";
  systemPrompt?: string;
  maxRecentImages?: number;
  text?: string;
  images?: GuiWorkerImageInput[];
}

export interface GuiWorkerOptions {
  createAgent: (opts: { systemPrompt?: string; maxRecentImages?: number }) => AgentLoop | Promise<AgentLoop>;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

function writeLine(output: NodeJS.WritableStream, payload: Record<string, unknown>): void {
  output.write(`${JSON.stringify(payload)}\n`);
}

async function resolveImages(inputs: GuiWorkerImageInput[] | undefined): Promise<MessageImageAttachment[]> {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const attachments: MessageImageAttachment[] = [];
  for (const item of inputs) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.dataUrl === "string" && item.dataUrl.startsWith("data:image/")) {
      attachments.push({
        url: item.dataUrl,
        detail: item.detail ?? "high",
      });
      continue;
    }
    if (typeof item.path === "string" && item.path.trim()) {
      attachments.push(await loadImageAsDataUrl(item.path.trim(), { detail: item.detail ?? "high" }));
    }
  }
  return attachments;
}

export async function runGuiWorkerStdio(options: GuiWorkerOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let agent = await options.createAgent({});
  await agent.waitForInit();

  writeLine(output, {
    type: "ready",
    version: 1,
    provider: agent.getProvider(),
    model: agent.getModel(),
    sessionId: agent.getSessionId(),
  });

  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let req: GuiWorkerRequest;
      try {
        req = JSON.parse(line) as GuiWorkerRequest;
      } catch (err) {
        writeLine(output, {
          ok: false,
          op: "unknown",
          error: err instanceof Error ? err.message : "Invalid JSON",
        });
        continue;
      }

      const id = req.id;
      if (req.op === "shutdown") {
        writeLine(output, { ...(id !== undefined ? { id } : {}), ok: true, op: "shutdown" });
        break;
      }

      if (req.op === "reset") {
        try {
          if (req.maxRecentImages !== undefined) {
            await agent.shutdown();
            agent = await options.createAgent({
              systemPrompt: req.systemPrompt ?? "",
              maxRecentImages: req.maxRecentImages,
            });
            await agent.waitForInit();
          } else {
            agent.reset(req.systemPrompt ?? "");
          }
          writeLine(output, {
            ...(id !== undefined ? { id } : {}),
            ok: true,
            op: "reset",
            sessionId: agent.getSessionId(),
          });
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : undefined;
          writeLine(output, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            op: "reset",
            error: err instanceof Error ? err.message : String(err),
            ...(status !== undefined ? { status } : {}),
          });
        }
        continue;
      }

      if (req.op === "step") {
        const startedAt = Date.now();
        try {
          const text = typeof req.text === "string" ? req.text : "";
          const attachments = await resolveImages(req.images);
          agent.addUserMessage(text, undefined, attachments);
          const outcome = await agent.runDetailed();
          const stats = agent.getSessionStats();
          writeLine(output, {
            ...(id !== undefined ? { id } : {}),
            ok: outcome.status === "succeeded",
            op: "step",
            outcome: outcome.status,
            text: outcome.text,
            sessionId: stats.sessionId,
            durationMs: Date.now() - startedAt,
            usage: {
              totalTokens: stats.tokens,
              promptTokens: stats.promptTokens,
              completionTokens: stats.completionTokens,
              ...(stats.costUsd ? { costUsd: stats.costUsd } : {}),
              ...(stats.cacheHitRate !== undefined ? { cacheHitRate: stats.cacheHitRate } : {}),
            },
          });
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : undefined;
          writeLine(output, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            op: "step",
            durationMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
            ...(status !== undefined ? { status } : {}),
          });
        }
        continue;
      }

      writeLine(output, {
        ...(id !== undefined ? { id } : {}),
        ok: false,
        op: String((req as { op?: unknown }).op ?? "unknown"),
        error: `Unsupported op: ${String((req as { op?: unknown }).op ?? "")}`,
      });
    }
  } finally {
    rl.close();
    try {
      await agent.shutdown();
    } catch {
      // ignore shutdown cleanup errors
    }
  }
}
