// ============================================================
// Phase F2.4: 团队硬预算上限与集中式 Egress 密钥代理（终端零真实 API Key）
// 支持 NaN/负数免疫与可选零依赖原子磁盘持久化。
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";

export interface TeamBudgetState {
  teamId: string;
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
  blocked: boolean;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export class TeamBudgetEnforcer {
  private readonly caps = new Map<string, number>();
  private readonly spent = new Map<string, number>();
  private readonly storagePath?: string;

  constructor(options: { storagePath?: string } = {}) {
    this.storagePath = options.storagePath;
    if (this.storagePath && fs.existsSync(this.storagePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.storagePath, "utf8")) as {
          caps?: Record<string, number>;
          spent?: Record<string, number>;
        };
        for (const [k, v] of Object.entries(raw.caps ?? {})) {
          if (Number.isFinite(v) && v >= 0) this.caps.set(k, v);
        }
        for (const [k, v] of Object.entries(raw.spent ?? {})) {
          if (Number.isFinite(v) && v >= 0) this.spent.set(k, v);
        }
      } catch {
        // ignore corrupted budget file on init
      }
    }
  }

  private persist(): void {
    if (!this.storagePath) return;
    writeJsonAtomic(this.storagePath, {
      caps: Object.fromEntries(this.caps.entries()),
      spent: Object.fromEntries(this.spent.entries()),
    });
  }

  setCap(teamId: string, capUsd: number): void {
    if (!Number.isFinite(capUsd) || capUsd < 0) {
      throw new RangeError("capUsd must be a finite non-negative number");
    }
    this.caps.set(teamId, capUsd);
    this.persist();
  }

  recordUsage(teamId: string, costUsd: number): TeamBudgetState {
    if (Number.isFinite(costUsd) && costUsd > 0) {
      const nextSpent = (this.spent.get(teamId) ?? 0) + costUsd;
      this.spent.set(teamId, nextSpent);
      this.persist();
    }
    return this.check(teamId);
  }

  check(teamId: string): TeamBudgetState {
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
