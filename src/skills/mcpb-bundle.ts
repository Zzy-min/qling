// ============================================================
// Phase F1: .mcpb 签名打包与校验（采用微软 MCP ESRP 方案预置 16384 字节 ZIP EOCD comment_length）
// 规避 MCPB Issue #282 ("Invalid comment length") 兼容缺陷
// ============================================================

import { createHmac, sign as cryptoSign, verify as cryptoVerify, timingSafeEqual } from "node:crypto";

export const ESRP_EOCD_COMMENT_BYTES = 16384;

export interface McpbSignatureEnvelope {
  format: "mcpb-esrp-v1";
  alg: "HMAC-SHA256" | "Ed25519" | "unsigned";
  signedAt: string;
  signature: string;
}

export interface McpbEntryInput {
  name: string;
  data: Buffer | string;
}

export interface McpbVerifyResult {
  valid: boolean;
  eocdCommentLength: number;
  esrpCompliant: boolean;
  alg: McpbSignatureEnvelope["alg"] | "unknown";
  entries: string[];
  error?: string;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoredZipCore(entries: McpbEntryInput[]): {
  zipPrefix: Buffer;
  centralDirOffset: number;
  centralDirSize: number;
  entryCount: number;
} {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(0, 8); // stored (no compression)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, dataBuf);

    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, 46);
    cdParts.push(cdHeader);

    offset += localHeader.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(cdParts);
  const zipPrefix = Buffer.concat([...localParts, centralDir]);
  return {
    zipPrefix,
    centralDirOffset: offset,
    centralDirSize: centralDir.length,
    entryCount: entries.length,
  };
}

export function packMcpbBundle(options: {
  files: McpbEntryInput[];
  signingSecret?: string;
  privateKeyPem?: string;
}): Buffer {
  const { zipPrefix, centralDirOffset, centralDirSize, entryCount } = buildStoredZipCore(options.files);
  const eocdHeader = Buffer.alloc(22);
  eocdHeader.writeUInt32LE(0x06054b50, 0);
  eocdHeader.writeUInt16LE(0, 4);
  eocdHeader.writeUInt16LE(0, 6);
  eocdHeader.writeUInt16LE(entryCount, 8);
  eocdHeader.writeUInt16LE(entryCount, 10);
  eocdHeader.writeUInt32LE(centralDirSize, 12);
  eocdHeader.writeUInt32LE(centralDirOffset, 16);
  eocdHeader.writeUInt16LE(ESRP_EOCD_COMMENT_BYTES, 20);

  const signedRegion = Buffer.concat([zipPrefix, eocdHeader]);
  let envelope: McpbSignatureEnvelope;
  if (options.privateKeyPem) {
    const sig = cryptoSign(null, signedRegion, options.privateKeyPem).toString("base64");
    envelope = { format: "mcpb-esrp-v1", alg: "Ed25519", signedAt: new Date().toISOString(), signature: sig };
  } else if (options.signingSecret) {
    const sig = createHmac("sha256", options.signingSecret).update(signedRegion).digest("hex");
    envelope = { format: "mcpb-esrp-v1", alg: "HMAC-SHA256", signedAt: new Date().toISOString(), signature: sig };
  } else {
    envelope = { format: "mcpb-esrp-v1", alg: "unsigned", signedAt: new Date().toISOString(), signature: "" };
  }

  const commentZone = Buffer.alloc(ESRP_EOCD_COMMENT_BYTES, 0);
  const envBytes = Buffer.from(JSON.stringify(envelope), "utf8");
  if (envBytes.length > ESRP_EOCD_COMMENT_BYTES) {
    throw new Error("Signature envelope exceeds 16384-byte ESRP EOCD zone");
  }
  envBytes.copy(commentZone, 0);
  return Buffer.concat([signedRegion, commentZone]);
}

function listCentralDirEntries(buf: Buffer, cdOffset: number, cdSize: number): string[] {
  const names: string[] = [];
  let pos = cdOffset;
  const end = Math.min(buf.length, cdOffset + cdSize);
  while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    names.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

export function verifyMcpbBundle(
  bundle: Buffer,
  options: { signingSecret?: string; publicKeyPem?: string } = {},
): McpbVerifyResult {
  const eocdOffset = bundle.length - ESRP_EOCD_COMMENT_BYTES - 22;
  if (eocdOffset < 0 || bundle.readUInt32LE(eocdOffset) !== 0x06054b50) {
    return {
      valid: false,
      eocdCommentLength: -1,
      esrpCompliant: false,
      alg: "unknown",
      entries: [],
      error: "Missing or non-ESRP 16384-byte EOCD signature zone",
    };
  }

  const commentLen = bundle.readUInt16LE(eocdOffset + 20);
  const cdSize = bundle.readUInt32LE(eocdOffset + 12);
  const cdOffset = bundle.readUInt32LE(eocdOffset + 16);
  const entries = listCentralDirEntries(bundle, cdOffset, cdSize);
  const esrpCompliant = commentLen === ESRP_EOCD_COMMENT_BYTES;
  if (!esrpCompliant) {
    return {
      valid: false,
      eocdCommentLength: commentLen,
      esrpCompliant: false,
      alg: "unknown",
      entries,
      error: `Expected ESRP EOCD comment_length=${ESRP_EOCD_COMMENT_BYTES}, got ${commentLen}`,
    };
  }

  const commentZone = bundle.subarray(eocdOffset + 22);
  const nullIdx = commentZone.indexOf(0);
  const jsonText = (nullIdx >= 0 ? commentZone.subarray(0, nullIdx) : commentZone).toString("utf8").trim();
  let envelope: McpbSignatureEnvelope;
  try {
    envelope = JSON.parse(jsonText) as McpbSignatureEnvelope;
  } catch {
    return {
      valid: false,
      eocdCommentLength: commentLen,
      esrpCompliant: true,
      alg: "unknown",
      entries,
      error: "Corrupted signature envelope in EOCD comment zone",
    };
  }

  const signedRegion = bundle.subarray(0, eocdOffset + 22);
  if (envelope.alg === "Ed25519") {
    if (!options.publicKeyPem) {
      return {
        valid: false,
        eocdCommentLength: commentLen,
        esrpCompliant: true,
        alg: "Ed25519",
        entries,
        error: "Ed25519 publicKeyPem required to verify bundle",
      };
    }
    const ok = cryptoVerify(null, signedRegion, options.publicKeyPem, Buffer.from(envelope.signature, "base64"));
    return {
      valid: ok,
      eocdCommentLength: commentLen,
      esrpCompliant: true,
      alg: "Ed25519",
      entries,
      ...(ok ? {} : { error: "Ed25519 signature verification failed" }),
    };
  }

  if (envelope.alg === "HMAC-SHA256") {
    if (!options.signingSecret) {
      return {
        valid: false,
        eocdCommentLength: commentLen,
        esrpCompliant: true,
        alg: "HMAC-SHA256",
        entries,
        error: "signingSecret required to verify HMAC-SHA256 bundle",
      };
    }
    const expected = createHmac("sha256", options.signingSecret).update(signedRegion).digest();
    const provided = Buffer.from(envelope.signature, "hex");
    const ok = provided.length === expected.length && timingSafeEqual(provided, expected);
    return {
      valid: ok,
      eocdCommentLength: commentLen,
      esrpCompliant: true,
      alg: "HMAC-SHA256",
      entries,
      ...(ok ? {} : { error: "HMAC-SHA256 signature verification failed" }),
    };
  }

  return {
    valid: !options.signingSecret && !options.publicKeyPem && envelope.alg === "unsigned",
    eocdCommentLength: commentLen,
    esrpCompliant: true,
    alg: envelope.alg,
    entries,
    ...(options.signingSecret || options.publicKeyPem
      ? { error: "Unsigned .mcpb rejected when signature verification is required" }
      : {}),
  };
}
