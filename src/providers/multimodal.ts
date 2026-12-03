// ============================================================
// 轻灵 — 原生多模态消息附件与滑动窗口裁剪（foundation 层）
// 仅依赖 node:fs/promises、node:path 与 types.ts，无业务副作用。
// ============================================================

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Message, MessageImageAttachment } from "../types.js";

const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DATA_IMAGE_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

export function parseImageDataUrl(url: string): { mimeType: string; base64: string } | null {
  if (typeof url !== "string") return null;
  const match = DATA_IMAGE_URL_RE.exec(url.trim());
  if (!match) return null;
  return {
    mimeType: match[1].toLowerCase(),
    base64: match[2],
  };
}

function detectImageMimeType(bytes: Buffer, filePath: string): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return null;
}

export async function loadImageAsDataUrl(
  filePath: string,
  options: { maxBytes?: number; detail?: "low" | "high" | "auto" } = {},
): Promise<MessageImageAttachment> {
  const resolved = path.resolve(filePath);
  const bytes = await fs.readFile(resolved);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  if (bytes.length === 0) {
    throw new Error(`Image file is empty: ${resolved}`);
  }
  if (bytes.length > maxBytes) {
    throw new Error(`Image file exceeds ${maxBytes} bytes: ${resolved} (${bytes.length} bytes)`);
  }
  const mimeType = detectImageMimeType(bytes, resolved);
  if (!mimeType) {
    throw new Error(`Unsupported or unrecognized image format: ${resolved}`);
  }
  return {
    url: `data:${mimeType};base64,${bytes.toString("base64")}`,
    mimeType,
    detail: options.detail ?? "high",
  };
}

/**
 * Non-destructively prune image attachments from older messages so only the last
 * `maxRecentImages` image-bearing messages retain base64/URL payloads.
 */
export function pruneHistoricalMessageImages(messages: Message[], maxRecentImages = 2): Message[] {
  const limit = Number.isFinite(maxRecentImages) ? Math.max(0, Math.floor(maxRecentImages)) : 2;
  const imageIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (Array.isArray(messages[i]?.images) && messages[i]!.images!.length > 0) {
      imageIndices.push(i);
    }
  }
  if (imageIndices.length <= limit) return messages;
  const keepSet = new Set(limit === 0 ? [] : imageIndices.slice(-limit));
  return messages.map((msg, idx) => {
    if (!msg.images?.length || keepSet.has(idx)) return msg;
    const { images: _dropped, ...rest } = msg;
    const note = "\n[earlier screenshot omitted]";
    return {
      ...rest,
      content: msg.content.includes("[earlier screenshot omitted]") ? msg.content : `${msg.content}${note}`,
    };
  });
}

export function toOpenAiMessageContent(message: Message): string | Array<Record<string, unknown>> {
  if (!message.images || message.images.length === 0) {
    return message.content;
  }
  const parts: Array<Record<string, unknown>> = [];
  if (message.content) {
    parts.push({ type: "text", text: message.content });
  }
  for (const img of message.images) {
    if (!img?.url) continue;
    parts.push({
      type: "image_url",
      image_url: {
        url: img.url,
        ...(img.detail ? { detail: img.detail } : {}),
      },
    });
  }
  return parts.length > 0 ? parts : message.content;
}

export function toAnthropicUserBlocks(message: Message): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (message.content) {
    blocks.push({ type: "text", text: message.content });
  }
  for (const img of message.images ?? []) {
    if (!img?.url) continue;
    const parsed = parseImageDataUrl(img.url);
    if (parsed) {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: parsed.mimeType,
          data: parsed.base64,
        },
      });
    } else {
      blocks.push({
        type: "image",
        source: {
          type: "url",
          url: img.url,
        },
      });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

export function toResponsesUserContent(message: Message): string | Array<Record<string, unknown>> {
  if (!message.images || message.images.length === 0) {
    return message.content;
  }
  const parts: Array<Record<string, unknown>> = [];
  if (message.content) {
    parts.push({ type: "input_text", text: message.content });
  }
  for (const img of message.images) {
    if (!img?.url) continue;
    parts.push({
      type: "input_image",
      image_url: img.url,
    });
  }
  return parts.length > 0 ? parts : message.content;
}
