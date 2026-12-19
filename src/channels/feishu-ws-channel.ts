// ============================================================
// 轻灵 - 飞书 WebSocket 长连接通道适配器（domain 层）
// 无需公网 HTTPS 回调，支持通过 @larksuiteoapi/node-sdk WSClient 或注入客户端监听 card.action.trigger。
// ============================================================

import { buildFeishuInteractiveCard } from "./feishu-channel.js";
import type { ApprovalRequest, ApprovalResponse, Channel } from "./types.js";

export interface FeishuCardActionPayload {
  requestId?: string;
  decision?: "allow" | "deny";
  actionKey?: string;
  proposalId?: string;
  tenantId?: string;
  operatorId?: string;
  messageId?: string;
  openMessageId?: string;
  rawValue: Record<string, unknown>;
  rawEvent: unknown;
}

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: unknown }): Promise<void> | void;
  close?: () => Promise<void> | void;
}

export interface FeishuAdapterTransport {
  send(card: Record<string, unknown>): Promise<{ messageId?: string } | void>;
  update(messageId: string, card: Record<string, unknown>): Promise<void>;
}

export interface FeishuWsChannelOptions {
  appId?: string;
  appSecret?: string;
  domain?: string;
  sendCard?: (card: Record<string, unknown>) => Promise<{ messageId?: string } | void>;
  updateCard?: (messageId: string, card: Record<string, unknown>) => Promise<void>;
  wsClientFactory?: (handlers: {
    onCardAction: (event: unknown) => Promise<unknown> | unknown;
  }) => FeishuWsClientLike;
  onCardAction?: (payload: FeishuCardActionPayload) => Promise<unknown> | unknown;
  /** Remote card approvals fail closed when this list is empty. */
  allowedOperatorIds?: string[];
  approvalTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseDecision(rawValue: Record<string, unknown>): "allow" | "deny" | undefined {
  if (typeof rawValue.approved === "boolean") {
    return rawValue.approved ? "allow" : "deny";
  }
  const decision = asNonEmptyString(rawValue.decision)?.toLowerCase();
  if (decision === "allow" || decision === "approve" || decision === "approved") {
    return "allow";
  }
  if (decision === "deny" || decision === "reject" || decision === "rejected") {
    return "deny";
  }
  return undefined;
}

/**
 * Safely parse a Feishu `card.action.trigger` event payload.
 * Returns `null` when the input is not an object or lacks an `action.value` object.
 */
export function parseFeishuCardActionEvent(event: unknown): FeishuCardActionPayload | null {
  if (!isRecord(event)) return null;
  const nestedEvent = isRecord(event.event) ? event.event : undefined;
  const action = isRecord(event.action)
    ? event.action
    : isRecord(nestedEvent?.action)
      ? nestedEvent.action
      : undefined;
  if (!action || !isRecord(action.value)) return null;

  const rawValue = action.value;
  const operator = isRecord(event.operator)
    ? event.operator
    : isRecord(nestedEvent?.operator)
      ? nestedEvent.operator
      : undefined;
  const context = isRecord(event.context)
    ? event.context
    : isRecord(nestedEvent?.context)
      ? nestedEvent.context
      : undefined;

  const openMessageId =
    asNonEmptyString(context?.open_message_id) ??
    asNonEmptyString(event.open_message_id) ??
    asNonEmptyString(nestedEvent?.open_message_id);
  const messageId =
    openMessageId ??
    asNonEmptyString(event.message_id) ??
    asNonEmptyString(nestedEvent?.message_id);

  return {
    requestId: asNonEmptyString(rawValue.requestId),
    decision: parseDecision(rawValue),
    actionKey: asNonEmptyString(rawValue.actionKey),
    proposalId: asNonEmptyString(rawValue.proposalId),
    tenantId: asNonEmptyString(rawValue.tenantId),
    operatorId:
      asNonEmptyString(operator?.open_id) ??
      asNonEmptyString(event.open_id) ??
      asNonEmptyString(nestedEvent?.open_id),
    messageId,
    openMessageId,
    rawValue,
    rawEvent: event,
  };
}

/**
 * Feishu WebSocket long-connection channel implementing `Channel` without requiring
 * a public HTTPS webhook endpoint.
 */
export class FeishuWsChannel implements Channel {
  readonly name = "feishu-ws";
  private userMessageHandler: ((msg: string) => Promise<void>) | null = null;
  private pendingApprovals = new Map<string, (resp: ApprovalResponse) => void>();
  private client: FeishuWsClientLike | null = null;
  private started = false;

  constructor(private readonly options: FeishuWsChannelOptions = {}) {}

  async start(): Promise<void> {
    if (this.started) return;

    if (this.options.wsClientFactory) {
      const client = this.options.wsClientFactory({
        onCardAction: (ev) => this.handleCardActionEvent(ev),
      });
      await client.start({ eventDispatcher: null });
      this.client = client;
      this.started = true;
      return;
    }

    const appId = this.options.appId?.trim();
    const appSecret = this.options.appSecret?.trim();
    if (!appId || !appSecret) {
      throw new Error("FeishuWsChannel requires appId and appSecret when wsClientFactory is not provided");
    }

    const sdkModuleName = "@larksuiteoapi/node-sdk";
    let lark: Record<string, unknown>;
    try {
      lark = (await import(sdkModuleName)) as Record<string, unknown>;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `FeishuWsChannel requires optional package "@larksuiteoapi/node-sdk" to be installed in the host app (${detail})`
      );
    }

    const EventDispatcherCtor = lark.EventDispatcher as
      | (new (params: Record<string, unknown>) => {
          register: (handlers: Record<string, (ev: unknown) => Promise<unknown> | unknown>) => unknown;
        })
      | undefined;
    const WSClientCtor = lark.WSClient as
      | (new (params: { appId: string; appSecret: string; domain?: unknown }) => FeishuWsClientLike)
      | undefined;

    if (!EventDispatcherCtor || !WSClientCtor) {
      throw new Error('Loaded "@larksuiteoapi/node-sdk" does not expose EventDispatcher and WSClient');
    }

    const eventDispatcher = new EventDispatcherCtor({}).register({
      "card.action.trigger": (ev: unknown) => this.handleCardActionEvent(ev),
    });
    const client = new WSClientCtor({
      appId,
      appSecret,
      ...(this.options.domain ? { domain: this.options.domain } : {}),
    });
    await client.start({ eventDispatcher });
    this.client = client;
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    const client = this.client;
    this.client = null;
    if (client?.close) {
      await client.close();
    }
    for (const [requestId, resolve] of this.pendingApprovals) {
      resolve({ requestId, decision: "deny", timestamp: Date.now() });
    }
    this.pendingApprovals.clear();
  }

  onUserMessage(handler: (msg: string) => Promise<void>): void {
    this.userMessageHandler = handler;
  }

  async receiveUserMessage(msg: string): Promise<void> {
    if (this.userMessageHandler) {
      await this.userMessageHandler(msg);
    }
  }

  resolveApproval(requestId: string, response: ApprovalResponse): boolean {
    const resolver = this.pendingApprovals.get(requestId);
    if (!resolver) return false;
    this.pendingApprovals.delete(requestId);
    resolver(response);
    return true;
  }

  async handleCardActionEvent(event: unknown): Promise<unknown> {
    const parsed = parseFeishuCardActionEvent(event);
    if (!parsed) return undefined;

    if (parsed.requestId && parsed.decision && this.isAllowedOperator(parsed.operatorId)) {
      this.resolveApproval(parsed.requestId, {
        requestId: parsed.requestId,
        decision: parsed.decision,
        timestamp: Date.now(),
        operatorId: parsed.operatorId,
      });
    }

    if (this.options.onCardAction) {
      return await this.options.onCardAction(parsed);
    }
    return undefined;
  }

  async sendCard(card: Record<string, unknown>): Promise<{ messageId?: string } | void> {
    if (!this.options.sendCard) {
      throw new Error("FeishuWsChannel.sendCard requires options.sendCard to be configured");
    }
    return await this.options.sendCard(card);
  }

  async updateCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (!this.options.updateCard) {
      throw new Error("FeishuWsChannel.updateCard requires options.updateCard to be configured");
    }
    await this.options.updateCard(messageId, card);
  }

  /**
   * Expose `{ send, update }` transport shape directly compatible with
   * `qling-crossborder-insight/server/im/adapters.mjs`.
   */
  asAdapterTransport(): FeishuAdapterTransport {
    return {
      send: (card) => this.sendCard(card),
      update: (messageId, card) => this.updateCard(messageId, card),
    };
  }

  async sendText(text: string): Promise<void> {
    await this.sendCard(
      buildFeishuInteractiveCard({
        title: "Qling 通知",
        markdown: text.slice(0, 4000),
        template: "blue",
      })
    );
  }

  async sendToolStart(toolName: string, args: Record<string, unknown>): Promise<void> {
    await this.sendCard(
      buildFeishuInteractiveCard({
        title: `开始执行工具：${toolName}`,
        markdown: `\`\`\`json\n${JSON.stringify(args).slice(0, 1200)}\n\`\`\``,
        template: "blue",
      })
    );
  }

  async sendToolResult(toolName: string, output: string, isError: boolean): Promise<void> {
    await this.sendCard(
      buildFeishuInteractiveCard({
        title: `${isError ? "❌" : "✅"} 工具结果：${toolName}`,
        markdown: output.slice(0, 2000) || "(empty)",
        template: isError ? "red" : "green",
      })
    );
  }

  async sendError(text: string): Promise<void> {
    await this.sendCard(
      buildFeishuInteractiveCard({
        title: "Qling 错误告警",
        markdown: text.slice(0, 3000),
        template: "red",
      })
    );
  }

  private isAllowedOperator(operatorId: string | undefined): boolean {
    const allowed = this.options.allowedOperatorIds ?? [];
    return allowed.length > 0 && Boolean(operatorId) && allowed.includes(operatorId!);
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    if ((this.options.allowedOperatorIds ?? []).length === 0) {
      return { requestId: request.id, decision: "deny", timestamp: Date.now() };
    }

    const timeoutMs = this.options.approvalTimeoutMs ?? 60_000;
    return new Promise<ApprovalResponse>((resolve) => {
      // Register before sending so an immediate card callback cannot be lost.
      this.resolveApproval(request.id, {
        requestId: request.id,
        decision: "deny",
        timestamp: Date.now(),
      });
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(request.id)) {
          resolve({ requestId: request.id, decision: "deny", timestamp: Date.now() });
        }
      }, timeoutMs);
      this.pendingApprovals.set(request.id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });

      void this.sendCard(
        buildFeishuInteractiveCard({
          title: `⚠️ 需要审批：${request.toolName}`,
          markdown: `**原因**：${request.reason}\n**ID**：\`${request.id}\``,
          template: "orange",
          actions: [
            { label: "允许", value: { requestId: request.id, approved: true } },
            { label: "拒绝", value: { requestId: request.id, approved: false } },
          ],
        })
      ).catch((err) => {
        console.error("[Feishu WS] Approval send failed: " + (err as Error).message);
        this.resolveApproval(request.id, {
          requestId: request.id,
          decision: "deny",
          timestamp: Date.now(),
        });
      });
    });
  }
}
