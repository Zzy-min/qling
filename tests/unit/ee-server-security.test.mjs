import test from "node:test";
import assert from "node:assert/strict";

import { startEnterpriseControlPlane } from "../../ee/dist/server.js";
import { signSsoToken } from "../../ee/dist/auth/rbac-sso.js";

const SECRET = "ee-test-secret";

function identity(sub, role = "developer", teamId = "team-a") {
  return {
    sub,
    email: `${sub}@example.com`,
    teamId,
    role,
    provider: "oidc",
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

async function post(instance, path, user, body) {
  const response = await fetch(instance.url + path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${signSsoToken(user, SECRET)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test("batch3: EE binds audit identity, budget writes, and team isolation", async (t) => {
  const instance = await startEnterpriseControlPlane({
    ssoSecret: SECRET,
    port: 0,
    host: "127.0.0.1",
  });
  t.after(async () => {
    instance.server.closeAllConnections();
    await instance.close();
  });

  const developer = identity("dev-1");
  const audit = await post(instance, "/api/v1/audit/events", developer, {
    actor: "forged-actor",
    approver: "forged-approver",
    endpointId: "endpoint-1",
    action: "write",
  });
  assert.equal(audit.status, 201);
  assert.equal(audit.body.actor, "dev-1");
  assert.equal(audit.body.approver, "dev-1");

  const crossTeamRead = await post(instance, "/api/v1/budgets/check", developer, {
    teamId: "team-b",
  });
  assert.equal(crossTeamRead.status, 403);
  assert.equal(crossTeamRead.body.error, "TENANT_FORBIDDEN");

  const readWithWrite = await post(instance, "/api/v1/budgets/check", developer, {
    teamId: "team-a",
    addCostUsd: 5,
  });
  assert.equal(readWithWrite.status, 403);
  assert.equal(readWithWrite.body.error, "BUDGET_WRITE_REQUIRED");
  assert.equal(instance.budgets.check("team-a").spentUsd, 0);

  const developerWrite = await post(instance, "/api/v1/budgets/usage", developer, {
    teamId: "team-a",
    addCostUsd: 5,
  });
  assert.equal(developerWrite.status, 403);
  assert.equal(developerWrite.body.error, "RBAC_FORBIDDEN");
  assert.equal(instance.budgets.check("team-a").spentUsd, 0);

  const admin = identity("admin-1", "admin", "team-a");
  const adminWrite = await post(instance, "/api/v1/budgets/usage", admin, {
    teamId: "team-b",
    addCostUsd: 2.5,
  });
  assert.equal(adminWrite.status, 200);
  assert.equal(adminWrite.body.teamId, "team-b");
  assert.equal(adminWrite.body.spentUsd, 2.5);

  const crossTeamHook = await post(instance, "/api/v1/webhooks/trigger", developer, {
    teamId: "team-b",
    payloadSummary: "forged",
  });
  assert.equal(crossTeamHook.status, 403);
  assert.equal(instance.scheduler.listTriggers().length, 0);

  const ownTeamHook = await post(instance, "/api/v1/webhooks/trigger", developer, {
    teamId: "team-a",
    payloadSummary: "legitimate",
  });
  assert.equal(ownTeamHook.status, 202);
  assert.equal(ownTeamHook.body.teamId, "team-a");
});
