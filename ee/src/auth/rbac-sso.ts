// ============================================================
// Phase F2.1: 统一身份与权限（OIDC/SAML SSO + SCIM 2.0 同步 + RBAC）
// ============================================================

import { createHmac, timingSafeEqual } from "node:crypto";

export type EnterpriseRole = "admin" | "developer" | "auditor";

export interface SsoIdentity {
  sub: string;
  email: string;
  teamId: string;
  role: EnterpriseRole;
  provider: "oidc" | "saml";
  exp: number;
}

export interface ScimUserRecord {
  id: string;
  userName: string;
  emails: Array<{ value: string; primary?: boolean }>;
  active: boolean;
  groups: string[];
  role: EnterpriseRole;
  updatedAt: string;
}

export function signSsoToken(identity: SsoIdentity, secret: string): string {
  const payload = Buffer.from(JSON.stringify(identity), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySsoBearer(token: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): SsoIdentity | null {
  const parts = String(token ?? "").trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expected = createHmac("sha256", secret).update(payloadB64, "utf8").digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }
  try {
    const identity = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as SsoIdentity;
    if (!identity.sub || !identity.role || identity.exp < nowSec) return null;
    return identity;
  } catch {
    return null;
  }
}

const ROLE_PERMISSIONS: Record<EnterpriseRole, Set<string>> = {
  admin: new Set(["policy:write", "policy:read", "scim:write", "scim:read", "audit:write", "audit:read", "budget:write", "budget:read", "webhook:trigger"]),
  developer: new Set(["policy:read", "audit:write", "audit:read", "budget:read", "webhook:trigger"]),
  auditor: new Set(["policy:read", "scim:read", "audit:read", "budget:read"]),
};

export function hasRbacPermission(role: EnterpriseRole, permission: string): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export class ScimDirectory {
  private readonly users = new Map<string, ScimUserRecord>();

  upsertUser(input: Omit<ScimUserRecord, "updatedAt">): ScimUserRecord {
    const rec: ScimUserRecord = { ...input, updatedAt: new Date().toISOString() };
    this.users.set(rec.id, rec);
    return rec;
  }

  listUsers(): ScimUserRecord[] {
    return [...this.users.values()];
  }

  deactivateUser(id: string): boolean {
    const existing = this.users.get(id);
    if (!existing) return false;
    this.users.set(id, { ...existing, active: false, updatedAt: new Date().toISOString() });
    return true;
  }
}
