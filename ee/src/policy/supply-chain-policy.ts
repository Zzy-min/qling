// ============================================================
// Phase F2.2: 集中式策略与供应链白名单（MXC 沙箱、外网域名白名单、.mcpb/SKILL.md 签名列表）
// ============================================================

export interface EnterprisePolicyBundle {
  version: number;
  updatedAt: string;
  mxcSandboxMode: "wxc-exec" | "mxc" | "docker" | "strict";
  egressDomainAllowlist: string[];
  requireSignedMcpb: boolean;
  trustedSkillSha256: string[];
}

export class SupplyChainPolicyStore {
  private policy: EnterprisePolicyBundle = {
    version: 1,
    updatedAt: new Date().toISOString(),
    mxcSandboxMode: "wxc-exec",
    egressDomainAllowlist: ["api.deepseek.com", "api.openai.com", "api.anthropic.com"],
    requireSignedMcpb: true,
    trustedSkillSha256: [],
  };

  getPolicy(): EnterprisePolicyBundle {
    return { ...this.policy, egressDomainAllowlist: [...this.policy.egressDomainAllowlist], trustedSkillSha256: [...this.policy.trustedSkillSha256] };
  }

  updatePolicy(patch: Partial<Omit<EnterprisePolicyBundle, "version" | "updatedAt">>): EnterprisePolicyBundle {
    this.policy = {
      ...this.policy,
      ...patch,
      version: this.policy.version + 1,
      updatedAt: new Date().toISOString(),
    };
    return this.getPolicy();
  }

  isSkillTrusted(sha256: string): boolean {
    if (!this.policy.requireSignedMcpb) return true;
    return this.policy.trustedSkillSha256.includes(sha256);
  }
}
