// Pure-TS Feishu webhook + WebSocket channel subpath export (zero native ABI).
export {
  FeishuWebhookChannel,
  buildFeishuSignature,
  buildFeishuInteractiveCard,
  type FeishuChannelOptions,
} from "../channels/feishu-channel.js";

export {
  FeishuWsChannel,
  parseFeishuCardActionEvent,
  type FeishuWsChannelOptions,
  type FeishuCardActionPayload,
  type FeishuWsClientLike,
  type FeishuAdapterTransport,
} from "../channels/feishu-ws-channel.js";

export type {
  Channel,
  ChannelMessage,
  ApprovalRequest,
  ApprovalResponse,
} from "../channels/types.js";
