// ============================================================
// Phase F2: Open Core Enterprise Control Plane HTTP MVP Server
// ============================================================

import * as http from "node:http";
import { hasRbacPermission, ScimDirectory, verifySsoBearer, type SsoIdentity } from "./auth/rbac-sso.js";
import { SupplyChainPolicyStore } from "./policy/supply-chain-policy.js";
import { EnterpriseAuditArchive, type EnterpriseAuditEventInput } from "./audit/audit-archive.js";
import { EgressKeyProxyRegistry, TeamBudgetEnforcer } from "./budget/team-budget-proxy.js";
import { CloudHeartbeatScheduler, type CloudTriggerEvent } from "./heartbeat/cloud-scheduler.js";

export interface ControlPlaneServerOptions {
  ssoSecret: string;
  port?: number;
  host?: string;
}

export interface ControlPlaneInstance {
  server: http.Server;
  url: string;
  scim: ScimDirectory;
  policies: SupplyChainPolicyStore;
  audit: EnterpriseAuditArchive;
  budgets: TeamBudgetEnforcer;
  egressProxy: EgressKeyProxyRegistry;
  scheduler: CloudHeartbeatScheduler;
  close(): Promise<void>;
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function startEnterpriseControlPlane(
  options: ControlPlaneServerOptions,
): Promise<ControlPlaneInstance> {
  const scim = new ScimDirectory();
  const policies = new SupplyChainPolicyStore();
  const audit = new EnterpriseAuditArchive();
  const budgets = new TeamBudgetEnforcer();
  const egressProxy = new EgressKeyProxyRegistry();
  const scheduler = new CloudHeartbeatScheduler();

  const authenticate = (req: http.IncomingMessage): SsoIdentity | null => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return null;
    return verifySsoBearer(auth.slice(7), options.ssoSecret);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname === "/health" && req.method === "GET") {
      res.end(JSON.stringify({ ok: true, plane: "qling-ee-control-plane" }));
      return;
    }

    const identity = authenticate(req);
    if (!identity) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: "SSO_UNAUTHORIZED" }));
      return;
    }

    const requirePerm = (perm: string): boolean => {
      if (!hasRbacPermission(identity.role, perm)) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "RBAC_FORBIDDEN", role: identity.role, required: perm }));
        return false;
      }
      return true;
    };

    try {
      if (url.pathname === "/api/v1/scim/Users" && req.method === "POST") {
        if (!requirePerm("scim:write")) return;
        const body = await readJson(req);
        const rec = scim.upsertUser({
          id: String(body.id ?? `usr-${Date.now()}`),
          userName: String(body.userName ?? ""),
          emails: Array.isArray(body.emails) ? (body.emails as Array<{ value: string }>) : [],
          active: body.active !== false,
          groups: Array.isArray(body.groups) ? (body.groups as string[]) : [],
          role: (body.role as "admin" | "developer" | "auditor") ?? "developer",
        });
        res.writeHead(201);
        res.end(JSON.stringify(rec));
        return;
      }

      if (url.pathname === "/api/v1/scim/Users" && req.method === "GET") {
        if (!requirePerm("scim:read")) return;
        res.end(JSON.stringify({ Resources: scim.listUsers() }));
        return;
      }

      if (url.pathname === "/api/v1/policies" && req.method === "GET") {
        if (!requirePerm("policy:read")) return;
        res.end(JSON.stringify(policies.getPolicy()));
        return;
      }

      if (url.pathname === "/api/v1/policies" && req.method === "PUT") {
        if (!requirePerm("policy:write")) return;
        const body = await readJson(req);
        res.end(JSON.stringify(policies.updatePolicy(body)));
        return;
      }

      if (url.pathname === "/api/v1/audit/events" && req.method === "POST") {
        if (!requirePerm("audit:write")) return;
        const body = (await readJson(req)) as unknown as EnterpriseAuditEventInput;
        const input: EnterpriseAuditEventInput = { ...body, actor: identity.sub };
        if (body.approver !== undefined) input.approver = identity.sub;
        res.writeHead(201);
        res.end(JSON.stringify(audit.append(input)));
        return;
      }

      if (url.pathname === "/api/v1/audit/verify" && req.method === "GET") {
        if (!requirePerm("audit:read")) return;
        res.end(JSON.stringify({ ...audit.verifyChain(), total: audit.list(10_000).length }));
        return;
      }

      if (url.pathname === "/api/v1/budgets/check" && req.method === "POST") {
        if (!requirePerm("budget:read")) return;
        const body = await readJson(req);
        const requestedTeamId = String(body.teamId ?? identity.teamId);
        if (identity.role !== "admin" && requestedTeamId !== identity.teamId) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "TENANT_FORBIDDEN" }));
          return;
        }
        const addCost = typeof body.addCostUsd === "number" && Number.isFinite(body.addCostUsd)
          ? body.addCostUsd
          : 0;
        if (addCost > 0) {
          res.writeHead(403);
          res.end(JSON.stringify({
            error: "BUDGET_WRITE_REQUIRED",
            required: "budget:write",
            endpoint: "/api/v1/budgets/usage",
          }));
          return;
        }
        const teamId = identity.role === "admin" ? requestedTeamId : identity.teamId;
        const state = budgets.check(teamId);
        res.writeHead(state.blocked ? 402 : 200);
        res.end(JSON.stringify(state));
        return;
      }

      if (url.pathname === "/api/v1/budgets/usage" && req.method === "POST") {
        if (!requirePerm("budget:write")) return;
        const body = await readJson(req);
        const requestedTeamId = String(body.teamId ?? identity.teamId);
        if (identity.role !== "admin" && requestedTeamId !== identity.teamId) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "TENANT_FORBIDDEN" }));
          return;
        }
        const addCost = typeof body.addCostUsd === "number" && Number.isFinite(body.addCostUsd)
          ? body.addCostUsd
          : 0;
        if (addCost <= 0) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "INVALID_COST" }));
          return;
        }
        const teamId = identity.role === "admin" ? requestedTeamId : identity.teamId;
        const state = budgets.recordUsage(teamId, addCost);
        res.writeHead(state.blocked ? 402 : 200);
        res.end(JSON.stringify(state));
        return;
      }

      if (url.pathname === "/api/v1/webhooks/trigger" && req.method === "POST") {
        if (!requirePerm("webhook:trigger")) return;
        const body = await readJson(req);
        const requestedTeamId = String(body.teamId ?? identity.teamId);
        if (identity.role !== "admin" && requestedTeamId !== identity.teamId) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "TENANT_FORBIDDEN" }));
          return;
        }
        const evt = scheduler.dispatchTrigger({
          source: (body.source as CloudTriggerEvent["source"]) ?? "alert_webhook",
          teamId: identity.role === "admin" ? requestedTeamId : identity.teamId,
          payloadSummary: String(body.payloadSummary ?? ""),
        });
        res.writeHead(202);
        res.end(JSON.stringify(evt));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    } catch (err) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
  });
  const addr = server.address() as { address: string; port: number };
  return {
    server,
    url: `http://${addr.address}:${addr.port}`,
    scim,
    policies,
    audit,
    budgets,
    egressProxy,
    scheduler,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
