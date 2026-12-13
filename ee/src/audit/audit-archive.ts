// ============================================================
// Phase F2.3: 不可篡改审计归档（DurableEventLog + OTel Trace 哈希链）
// 支持可选零依赖 JSONL 磁盘持久化。
// ============================================================

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withStateLock } from "../state-lock.js";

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
  private records: EnterpriseAuditRecord[] = [];
  private readonly storagePath?: string;
  private corrupt = false;
  private stamp?: string;
  private needsSeparator = false;

  constructor(options: { storagePath?: string } = {}) {
    this.storagePath = options.storagePath && path.resolve(options.storagePath);
    this.refresh();
  }

  private fileStamp(): string | undefined {
    const stat = fs.statSync(this.storagePath!, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }

  private refresh(): void {
    if (!this.storagePath || this.corrupt) return;
    try {
      const stamp = this.fileStamp();
      if (stamp === this.stamp) return;
      const previous = this.records;
      const raw = stamp ? fs.readFileSync(this.storagePath, "utf8") : "";
      this.needsSeparator = raw.length > 0 && !raw.endsWith("\n");
      const lines = raw.split(/\r?\n/);
      if (!this.needsSeparator) lines.pop();
      this.records = [];
      for (const line of lines) {
        const value = JSON.parse(line);
        const known = previous[this.records.length];
        if (!value || typeof value !== "object" || (known && known.hash !== value.hash)) {
          throw new Error("Invalid audit prefix");
        }
        this.records.push(value);
      }
      this.corrupt = previous.length > this.records.length || !this.validate().valid;
      this.stamp = stamp;
    } catch {
      this.corrupt = true;
    }
  }

  append(input: EnterpriseAuditEventInput): EnterpriseAuditRecord {
    return this.storagePath ? withStateLock(this.storagePath, () => this.appendLocked(input)) : this.appendLocked(input);
  }

  private appendLocked(input: EnterpriseAuditEventInput): EnterpriseAuditRecord {
    this.refresh();
    if (this.corrupt) throw new Error("Cannot append to a corrupt audit archive");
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
    if (this.storagePath) {
      fs.appendFileSync(this.storagePath, `${this.needsSeparator ? "\n" : ""}${JSON.stringify(record)}\n`, { mode: 0o600 });
      this.needsSeparator = false;
      this.stamp = this.fileStamp();
    }
    this.records.push(structuredClone(record));
    return record;
  }

  list(limit = 100): EnterpriseAuditRecord[] {
    this.refresh();
    return structuredClone(this.records.slice(-Math.max(1, limit)));
  }

  verifyChain(): { valid: boolean; brokenAtSeq?: number } {
    this.refresh();
    return this.validate();
  }

  private validate(): { valid: boolean; brokenAtSeq?: number } {
    let expectedPrev = "0".repeat(64);
    for (const [index, rec] of this.records.entries()) {
      if (rec.seq !== index + 1) return { valid: false, brokenAtSeq: index + 1 };
      if (rec.prevHash !== expectedPrev) return { valid: false, brokenAtSeq: rec.seq };
      const { hash, ...unsigned } = rec;
      if (hashAuditRecord(unsigned) !== hash) return { valid: false, brokenAtSeq: rec.seq };
      expectedPrev = hash;
    }
    return this.corrupt ? { valid: false, brokenAtSeq: this.records.length + 1 } : { valid: true };
  }
}
