// ============================================================
// Phase F2.3: 不可篡改审计归档（DurableEventLog + OTel Trace 哈希链）
// 支持可选零依赖 JSONL 磁盘持久化。
// ============================================================

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface EnterpriseAuditEventInput {
  actor: string;
  endpointId: string;
  action: string;
  filesTouched?: string[];
  commands?: string[];
  approver?: string;
  traceId?: string;
}

export interface EnterpriseAuditRecord extends EnterpriseAuditEventInput {
  seq: number;
  timestamp: string;
  prevHash: string;
  hash: string;
}

function hashAuditRecord(body: Omit<EnterpriseAuditRecord, "hash">): string {
  return createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
}

export class EnterpriseAuditArchive {
  private readonly records: EnterpriseAuditRecord[] = [];
  private readonly storagePath?: string;

  constructor(options: { storagePath?: string } = {}) {
    this.storagePath = options.storagePath;
    if (this.storagePath && fs.existsSync(this.storagePath)) {
      try {
        const lines = fs.readFileSync(this.storagePath, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          this.records.push(JSON.parse(line) as EnterpriseAuditRecord);
        }
      } catch {
        // ignore unreadable archive on init
      }
    }
  }

  append(input: EnterpriseAuditEventInput): EnterpriseAuditRecord {
    const prevHash = this.records.length > 0 ? this.records[this.records.length - 1].hash : "0".repeat(64);
    const unsigned: Omit<EnterpriseAuditRecord, "hash"> = {
      seq: this.records.length + 1,
      timestamp: new Date().toISOString(),
      actor: input.actor,
      endpointId: input.endpointId,
      action: input.action,
      ...(input.filesTouched ? { filesTouched: input.filesTouched } : {}),
      ...(input.commands ? { commands: input.commands } : {}),
      ...(input.approver ? { approver: input.approver } : {}),
      ...(input.traceId ? { traceId: input.traceId } : {}),
      prevHash,
    };
    const record: EnterpriseAuditRecord = { ...unsigned, hash: hashAuditRecord(unsigned) };
    this.records.push(record);
    if (this.storagePath) {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      fs.appendFileSync(this.storagePath, `${JSON.stringify(record)}\n`, "utf8");
    }
    return record;
  }

  list(limit = 100): EnterpriseAuditRecord[] {
    return this.records.slice(-Math.max(1, limit));
  }

  verifyChain(): { valid: boolean; brokenAtSeq?: number } {
    let expectedPrev = "0".repeat(64);
    for (const rec of this.records) {
      if (rec.prevHash !== expectedPrev) return { valid: false, brokenAtSeq: rec.seq };
      const { hash, ...unsigned } = rec;
      if (hashAuditRecord(unsigned) !== hash) return { valid: false, brokenAtSeq: rec.seq };
      expectedPrev = hash;
    }
    return { valid: true };
  }
}
