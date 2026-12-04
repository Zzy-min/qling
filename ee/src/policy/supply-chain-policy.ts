// ============================================================
// Phase F2.2: 集中式策略与供应链白名单（MXC 沙箱、外网域名白名单、.mcpb/SKILL.md 签名列表）
// 支持可选零依赖 JSON 原子磁盘持久化。
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";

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
  private readonly storagePath?: string;

  constructor(options: { storagePath?: string } = {}) {
    this.storagePath = options.storagePath;
    if (this.storagePath && fs.existsSync(this.storagePath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(this.storagePath, "utf8")) as Partial<EnterprisePolicyBundle>;
        if (loaded && typeof loaded === "object") {
          this.policy = {
            ...this.policy,
            ...loaded,
            egressDomainAllowlist: Array.isArray(loaded.egressDomainAllowlist)
              ? loaded.egressDomainAllowlist
              : this.policy.egressDomainAllowlist,
            trustedSkillSha256: Array.isArray(loaded.trustedSkillSha256)
              ? loaded.trustedSkillSha256
              : this.policy.trustedSkillSha256,
          };
        }
      } catch {
        // ignore corrupted policy file on init
      }
    }
  }

  getPolicy(): EnterprisePolicyBundle {
    return {
      ...this.policy,
      egressDomainAllowlist: [...this.policy.egressDomainAllowlist],
      trustedSkillSha256: [...this.policy.trustedSkillSha256],
    };
  }

  updatePolicy(patch: Partial<Omit<EnterprisePolicyBundle, "version" | "updatedAt">>): EnterprisePolicyBundle {
    this.policy = {
      ...this.policy,
      ...patch,
      version: this.policy.version + 1,
      updatedAt: new Date().toISOString(),
    };
    if (this.storagePath) {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      const tmp = `${this.storagePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.policy, null, 2), "utf8");
      fs.renameSync(tmp, this.storagePath);
    }
    return this.getPolicy();
  }

  isSkillTrusted(sha256: string): boolean {
    if (!this.policy.requireSignedMcpb) return true;
    return this.policy.trustedSkillSha256.includes(sha256);
  }
}
