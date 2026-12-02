// ============================================================
// 轻灵 - A2A v1.0.0 Agent Card 生成与 RFC 7515 JWS 签名/验签（domain 层）
// 支持 HS256 (HMAC-SHA256) 与 EdDSA (Ed25519)，用于 /.well-known/agent-card.json 发现。
// ============================================================

import { createHmac, sign, timingSafeEqual, verify } from "node:crypto";
import { getPackageVersion } from "../package-version.js";

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2AAgentCapabilities {
  streaming: boolean;
  pushNotifications: boolean;
  stateTransitionHistory: boolean;
}

export interface A2AAgentCard {
  protocolVersion: "1.0.0";
  name: string;
  description: string;
  url: string;
  version: string;
  capabilities: A2AAgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
  authentication: {
    schemes: string[];
  };
}

export interface A2ASignedEnvelope {
  card: A2AAgentCard;
  jws: string;
}

export interface BuildA2AAgentCardOptions {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  capabilities?: Partial<A2AAgentCapabilities>;
  skills?: A2AAgentSkill[];
  authSchemes?: string[];
}

export type SignA2AJwsOptions =
  | { alg: "HS256"; secret: string; kid?: string }
  | { alg: "EdDSA"; privateKeyPem: string; kid?: string };

export type VerifyA2AJwsOptions =
  | { alg: "HS256"; secret: string }
  | { alg: "EdDSA"; publicKeyPem: string };

const DEFAULT_A2A_SKILLS: A2AAgentSkill[] = [
  {
    id: "workspace-coding",
    name: "Workspace Engineering",
    description: "Read, edit, search, and verify codebases within workspace sandbox boundaries.",
    tags: ["coding", "filesystem", "verification"],
  },
  {
    id: "mission-execution",
    name: "Autonomous Mission Execution",
    description: "Execute durable background missions with checkpointing, pause/resume, and audit logs.",
    tags: ["mission", "durable", "orchestration"],
  },
  {
    id: "computer-use",
    name: "Hybrid Computer Use",
    description: "Inspect accessibility trees, browser DOMs, and desktop UI safely with lease checks.",
    tags: ["gui", "browser", "automation"],
  },
];

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

export function buildA2AAgentCard(options: BuildA2AAgentCardOptions = {}): A2AAgentCard {
  return {
    protocolVersion: "1.0.0",
    name: options.name ?? "Qling",
    description:
      options.description ??
      "Qling local-first autonomous coding and desktop agent runtime.",
    url: options.url ?? "http://127.0.0.1:9998",
    version: options.version ?? getPackageVersion(),
    capabilities: {
      streaming: options.capabilities?.streaming ?? true,
      pushNotifications: options.capabilities?.pushNotifications ?? true,
      stateTransitionHistory: options.capabilities?.stateTransitionHistory ?? true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills:
      options.skills && options.skills.length > 0
        ? options.skills.map((skill) => ({ ...skill, tags: [...skill.tags] }))
        : DEFAULT_A2A_SKILLS.map((skill) => ({ ...skill, tags: [...skill.tags] })),
    authentication: {
      schemes:
        options.authSchemes && options.authSchemes.length > 0
          ? [...options.authSchemes]
          : ["Bearer"],
    },
  };
}

export function signAgentCardJws(card: A2AAgentCard, options: SignA2AJwsOptions): string {
  const header: Record<string, unknown> = {
    alg: options.alg,
    typ: "JWS",
  };
  if (options.kid) {
    header.kid = options.kid;
  }
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(card));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  let signature: Buffer;
  if (options.alg === "HS256") {
    if (!options.secret) {
      throw new Error("HS256 signing requires a non-empty secret");
    }
    signature = createHmac("sha256", options.secret).update(signingInput, "utf8").digest();
  } else {
    if (!options.privateKeyPem) {
      throw new Error("EdDSA signing requires a privateKeyPem");
    }
    signature = sign(null, Buffer.from(signingInput, "utf8"), options.privateKeyPem);
  }

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function verifyAgentCardJws(
  jws: string,
  options: VerifyA2AJwsOptions
): {
  valid: boolean;
  card?: A2AAgentCard;
  header?: Record<string, unknown>;
  reason?: string;
} {
  const parts = String(jws ?? "").split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { valid: false, reason: "malformed_jws_compact_serialization" };
  }

  const [encodedHeader, encodedPayload, encodedSig] = parts;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader).toString("utf8")) as Record<string, unknown>;
  } catch {
    return { valid: false, reason: "invalid_jws_header_json" };
  }

  if (header.alg !== options.alg) {
    return { valid: false, reason: `alg_mismatch:${String(header.alg ?? "")}` };
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const providedSig = base64UrlDecode(encodedSig);

  if (options.alg === "HS256") {
    const expectedSig = createHmac("sha256", options.secret)
      .update(signingInput, "utf8")
      .digest();
    if (
      providedSig.length !== expectedSig.length ||
      !timingSafeEqual(providedSig, expectedSig)
    ) {
      return { valid: false, reason: "invalid_signature" };
    }
  } else {
    let ok = false;
    try {
      ok = verify(null, Buffer.from(signingInput, "utf8"), options.publicKeyPem, providedSig);
    } catch {
      ok = false;
    }
    if (!ok) {
      return { valid: false, reason: "invalid_signature" };
    }
  }

  try {
    const card = JSON.parse(base64UrlDecode(encodedPayload).toString("utf8")) as A2AAgentCard;
    return { valid: true, card, header };
  } catch {
    return { valid: false, reason: "invalid_jws_payload_json" };
  }
}
