// ============================================================
// Phase E3: 中文 IM 7×24h 双向交互审批卡片（HMAC 防重放签名 + 审批/拒绝/急停回调）
// ============================================================

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type InteractiveCardPlatform = "feishu" | "wecom" | "dingtalk" | "discord";
export type CardActionDecision = "approve" | "deny" | "kill_switch";

export interface SignedCardCallbackPayload {
  callbackId: string;
  platform: InteractiveCardPlatform;
  requestId: string;
  action: CardActionDecision;
  expiresAt: number;
  signature: string;
}

export class CardCallbackStore {
  private readonly pending = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
  }

  private prune(nowMs: number): void {
    for (const [id, exp] of this.pending.entries()) {
      if (exp < nowMs) this.pending.delete(id);
    }
    while (this.pending.size > this.maxEntries) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  issue(ttlMs = 15 * 60_000, nowMs = Date.now()): { callbackId: string; expiresAt: number } {
    this.prune(nowMs);
    const callbackId = randomBytes(12).toString("hex");
    const expiresAt = nowMs + Math.max(5_000, Math.floor(ttlMs));
    this.pending.set(callbackId, expiresAt);
    return { callbackId, expiresAt };
  }

  consume(callbackId: string, expiresAt: number, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const recorded = this.pending.get(callbackId);
    if (recorded === undefined || recorded !== expiresAt || recorded < nowMs) {
      return false;
    }
    this.pending.delete(callbackId);
    return true;
  }
}

export function signCardCallback(
  input: Omit<SignedCardCallbackPayload, "signature">,
  secret: string,
): SignedCardCallbackPayload {
  const canonical = `${input.callbackId}:${input.platform}:${input.requestId}:${input.action}:${input.expiresAt}`;
  const signature = createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
  return { ...input, signature };
}

export function verifyAndConsumeCardCallback(
  payload: SignedCardCallbackPayload,
  secret: string,
  store: CardCallbackStore,
  nowMs = Date.now(),
): boolean {
  if (!payload || !payload.callbackId || !payload.signature) return false;
  if (!store.consume(payload.callbackId, payload.expiresAt, nowMs)) return false;
  const canonical = `${payload.callbackId}:${payload.platform}:${payload.requestId}:${payload.action}:${payload.expiresAt}`;
  const expected = createHmac("sha256", secret).update(canonical, "utf8").digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(String(payload.signature), "hex");
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function buildSignedApprovalCard(options: {
  platform: InteractiveCardPlatform;
  title: string;
  summary: string;
  requestId: string;
  secret: string;
  store: CardCallbackStore;
  ttlMs?: number;
}): {
  card: Record<string, unknown>;
  callbacks: Record<CardActionDecision, SignedCardCallbackPayload>;
} {
  const mkAction = (action: CardActionDecision): SignedCardCallbackPayload => {
    const issued = options.store.issue(options.ttlMs);
    return signCardCallback(
      {
        callbackId: issued.callbackId,
        platform: options.platform,
        requestId: options.requestId,
        action,
        expiresAt: issued.expiresAt,
      },
      options.secret,
    );
  };

  const callbacks: Record<CardActionDecision, SignedCardCallbackPayload> = {
    approve: mkAction("approve"),
    deny: mkAction("deny"),
    kill_switch: mkAction("kill_switch"),
  };

  if (options.platform === "feishu") {
    return {
      callbacks,
      card: {
        msg_type: "interactive",
        card: {
          header: { title: { tag: "plain_text", content: options.title }, template: "orange" },
          elements: [
            { tag: "div", text: { tag: "lark_md", content: options.summary } },
            {
              tag: "action",
              actions: [
                { tag: "button", text: { tag: "plain_text", content: "批准执行" }, type: "primary", value: callbacks.approve },
                { tag: "button", text: { tag: "plain_text", content: "拒绝" }, type: "default", value: callbacks.deny },
                { tag: "button", text: { tag: "plain_text", content: "触发 KillSwitch" }, type: "danger", value: callbacks.kill_switch },
              ],
            },
          ],
        },
      },
    };
  }

  return {
    callbacks,
    card: {
      platform: options.platform,
      title: options.title,
      markdown: options.summary,
      actions: [
        { label: "批准执行", payload: callbacks.approve },
        { label: "拒绝", payload: callbacks.deny },
        { label: "触发 KillSwitch", payload: callbacks.kill_switch },
      ],
    },
  };
}
