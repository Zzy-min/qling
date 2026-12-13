// ============================================================
// Phase F2.4: 团队硬预算上限与集中式 Egress 密钥代理（终端零真实 API Key）
// 支持 NaN/负数免疫与可选零依赖原子磁盘持久化。
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";
import { withStateLock } from "../state-lock.js";

export interface TeamBudgetState {
  teamId: string;
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
  blocked: boolean;
}

export class TeamBudgetEnforcer {
  private caps = new Map<string, number>();
  private spent = new Map<string, number>();
  private readonly storagePath?: string;
  private persisted = false;

  constructor(options: { storagePath?: string } = {}) {
    this.storagePath = options.storagePath && path.resolve(options.storagePath);
    this.refresh();
  }

  private refresh(): boolean {
    if (!this.storagePath) return true;
    try {
      const data = JSON.parse(fs.readFileSync(this.storagePath, "utf8"));
      const valid = (values: unknown): values is Record<string, number> =>
        values !== null && typeof values === "object" && !Array.isArray(values) &&
        Object.values(values).every(n => Number.isFinite(n) && n >= 0);
      if (!valid(data.caps) || !valid(data.spent)) return false;
      this.caps = new Map(Object.entries<number>(data.caps));
      this.spent = new Map(Object.entries<number>(data.spent));
      this.persisted = true;
      return true;
    } catch (error) {
      return !this.persisted && (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private update(change: () => void): boolean {
    const file = this.storagePath;
    if (!file) { change(); return true; }
    return withStateLock(file, lock => {
      const tmp = path.join(lock, "next");
      try {
        if (!this.refresh()) return false;
        change();
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({
            caps: Object.fromEntries(this.caps), spent: Object.fromEntries(this.spent),
          }));
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
        this.persisted = true;
        return true;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    });
  }

  setCap(teamId: string, capUsd: number): void {
    if (!Number.isFinite(capUsd) || capUsd < 0) {
      throw new RangeError("capUsd must be a finite non-negative number");
    }
    if (!this.update(() => this.caps.set(teamId, capUsd))) throw new Error("Invalid budget store");
  }

  recordUsage(teamId: string, costUsd: number): TeamBudgetState {
    if (Number.isFinite(costUsd) && costUsd > 0) {
      if (!this.update(() => {
        const next = (this.spent.get(teamId) ?? 0) + costUsd;
        if (!Number.isFinite(next)) throw new RangeError("Budget overflow");
        this.spent.set(teamId, next);
      })) return this.blocked(teamId);
    }
    return this.check(teamId);
  }

  private blocked(teamId: string): TeamBudgetState {
    return { teamId, capUsd: 0, spentUsd: 0, remainingUsd: 0, blocked: true };
  }

  check(teamId: string): TeamBudgetState {
    if (!this.refresh()) return this.blocked(teamId);
    const capUsd = this.caps.get(teamId) ?? Number.POSITIVE_INFINITY;
    const spentUsd = this.spent.get(teamId) ?? 0;
    const remainingUsd = Number.isFinite(capUsd) ? Math.max(0, capUsd - spentUsd) : Number.POSITIVE_INFINITY;
    return {
      teamId,
      capUsd: Number.isFinite(capUsd) ? capUsd : -1,
      spentUsd: Number(spentUsd.toFixed(6)),
      remainingUsd: Number.isFinite(remainingUsd) ? Number(remainingUsd.toFixed(6)) : -1,
      blocked: Number.isFinite(capUsd) && spentUsd >= capUsd,
    };
  }
}

export class EgressKeyProxyRegistry {
  private readonly keys = new Map<string, { endpoint: string; upstreamKey: string }>();

  registerUpstream(provider: string, endpoint: string, upstreamKey: string): void {
    this.keys.set(provider, { endpoint, upstreamKey });
  }

  resolveUpstream(provider: string): { endpoint: string; configured: boolean } {
    const entry = this.keys.get(provider);
    if (!entry) return { endpoint: "", configured: false };
    // Never expose raw upstreamKey to endpoint clients; proxy injects Authorization server-side.
    return { endpoint: entry.endpoint, configured: Boolean(entry.upstreamKey) };
  }
}
