import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { validateAaifSkillMarkdown } from "../../dist/skills/aaif-validator.js";
import { ESRP_EOCD_COMMENT_BYTES, packMcpbBundle, verifyMcpbBundle } from "../../dist/skills/mcpb-bundle.js";
import { skillCommand } from "../../dist/commands/skill.js";
import { signSsoToken } from "../../ee/dist/auth/rbac-sso.js";
import { startEnterpriseControlPlane } from "../../ee/dist/server.js";

describe("Phase F AAIF Skills, .mcpb ESRP Signing & ee/ Enterprise Control Plane", () => {
  it("F1. AAIF validator enforces 6-field Frontmatter and ESRP .mcpb packs/verifies 16384-byte EOCD zone", async () => {
    const validMd = [
      "---",
      "name: release-audit",
      "description: Verify release artifacts and SHA-256 manifests before shipping",
      "license: MIT",
      "compatibility: win32, linux",
      "allowed-tools: read bash",
      "metadata:",
      "  author: qling",
      "---",
      "# Release Audit",
      "Run verification.",
    ].join("\n");

    const okRes = validateAaifSkillMarkdown(validMd);
    assert.equal(okRes.valid, true);
    assert.equal(okRes.frontmatter.name, "release-audit");
    assert.ok(okRes.startupTokenEstimate <= 150);

    const badRes = validateAaifSkillMarkdown("---\nname: Invalid Name!\n---\n");
    assert.equal(badRes.valid, false);

    // .mcpb ESRP pack + verify + tamper test
    const secret = "mcpb-esrp-secret";
    const bundle = packMcpbBundle({
      files: [{ name: "SKILL.md", data: validMd }],
      signingSecret: secret,
    });
    const verified = verifyMcpbBundle(bundle, { signingSecret: secret });
    assert.equal(verified.valid, true);
    assert.equal(verified.esrpCompliant, true);
    assert.equal(verified.eocdCommentLength, ESRP_EOCD_COMMENT_BYTES);
    assert.deepEqual(verified.entries, ["SKILL.md"]);

    const tampered = Buffer.from(bundle);
    tampered[35] ^= 0xff;
    const badVerify = verifyMcpbBundle(tampered, { signingSecret: secret });
    assert.equal(badVerify.valid, false);

    // /skill validate + pack-mcpb + verify-mcpb integration
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-f1-mcpb-"));
    const prevSecret = process.env.QLING_MCPB_SIGNING_SECRET;
    process.env.QLING_MCPB_SIGNING_SECRET = secret;
    try {
      const skillDir = path.join(tmpDir, "skill");
      await fs.mkdir(skillDir, { recursive: true });
      const skillFile = path.join(skillDir, "SKILL.md");
      await fs.writeFile(skillFile, validMd, "utf8");
      const outMcpb = path.join(tmpDir, "release-audit.mcpb");

      const lines = [];
      const ctx = { writeLine: (l) => lines.push(l), writeError: (e) => assert.fail(e) };
      await skillCommand.execute(["validate", skillFile], ctx);
      await skillCommand.execute(["pack-mcpb", skillDir, outMcpb], ctx);
      await skillCommand.execute(["verify-mcpb", outMcpb], ctx);
      assert.equal(lines.length, 3);
      assert.ok(lines[2].includes("16384B"));
    } finally {
      if (prevSecret === undefined) delete process.env.QLING_MCPB_SIGNING_SECRET;
      else process.env.QLING_MCPB_SIGNING_SECRET = prevSecret;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("F2. ee/ Enterprise Control Plane MVP enforces SSO/RBAC, SCIM, supply-chain policy, hash-chained audit, budget cap & cloud triggers", async () => {
    const ssoSecret = "ee-sso-secret";
    const cp = await startEnterpriseControlPlane({ ssoSecret });
    try {
      const adminToken = signSsoToken({
        sub: "u-admin",
        email: "admin@qling.ai",
        teamId: "fin-ops",
        role: "admin",
        provider: "oidc",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }, ssoSecret);
      const auditorToken = signSsoToken({
        sub: "u-auditor",
        email: "auditor@qling.ai",
        teamId: "fin-ops",
        role: "auditor",
        provider: "saml",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }, ssoSecret);

      // 1. Auditor cannot mutate policy (403), Admin can (200)
      const forbidden = await fetch(`${cp.url}/api/v1/policies`, {
        method: "PUT",
        headers: { authorization: `Bearer ${auditorToken}`, "content-type": "application/json" },
        body: JSON.stringify({ requireSignedMcpb: true }),
      });
      assert.equal(forbidden.status, 403);

      const updated = await fetch(`${cp.url}/api/v1/policies`, {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ trustedSkillSha256: ["abc123"] }),
      });
      assert.equal(updated.status, 200);
      assert.equal(cp.policies.isSkillTrusted("abc123"), true);

      // 2. SCIM sync
      const scimRes = await fetch(`${cp.url}/api/v1/scim/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id: "emp-1", userName: "alice", role: "developer" }),
      });
      assert.equal(scimRes.status, 201);

      // 3. Hash-chained audit archive
      await fetch(`${cp.url}/api/v1/audit/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ actor: "alice", endpointId: "win11-01", action: "run_bash", commands: ["npm test"] }),
      });
      const verifyRes = await (await fetch(`${cp.url}/api/v1/audit/verify`, {
        headers: { authorization: `Bearer ${auditorToken}` },
      })).json();
      assert.equal(verifyRes.valid, true);
      assert.equal(verifyRes.total, 1);

      // 4. Hard team budget cap + Egress key proxy non-disclosure
      cp.budgets.setCap("fin-ops", 1.0);
      cp.egressProxy.registerUpstream("deepseek", "https://api.deepseek.com/v1", "sk-secret-ee");
      assert.equal(cp.egressProxy.resolveUpstream("deepseek").configured, true);
      const bRes = await fetch(`${cp.url}/api/v1/budgets/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ teamId: "fin-ops", addCostUsd: 1.5 }),
      });
      assert.equal(bRes.status, 402);

      // 5. Cloud webhook trigger
      const trigRes = await fetch(`${cp.url}/api/v1/webhooks/trigger`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ source: "github_pr", teamId: "fin-ops", payloadSummary: "PR #42 CI failed" }),
      });
      assert.equal(trigRes.status, 202);
    } finally {
      await cp.close();
    }
  });
});
