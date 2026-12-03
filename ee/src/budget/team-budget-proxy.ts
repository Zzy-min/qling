// ============================================================
// Phase F2.4: 团队硬预算上限与集中式 Egress 密钥代理（终端零真实 API Key）
// ============================================================

export interface TeamBudgetState {
  teamId: string;
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
  blocked: boolean;
}

export class TeamBudgetEnforcer {
  private readonly caps = new Map<string, number>();
  private readonly spent = new Map<string, number>();

  setCap(teamId: string, capUsd: number): void {
    this.caps.set(teamId, Math.max(0, capUsd));
  }

  recordUsage(teamId: string, costUsd: number): TeamBudgetState {
    const nextSpent = (this.spent.get(teamId) ?? 0) + Math.max(0, costUsd);
    this.spent.set(teamId, nextSpent);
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
