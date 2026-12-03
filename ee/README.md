# Qling Enterprise Control Plane (`ee/`)

Qling adheres to an Open Core boundary:
- **Core Runtime (root repo)**: MIT licensed, local-first, BYOAPI zero markup.
- **Enterprise Control Plane (`ee/`)**: Commercial/team governance plane providing:
  1. Unified Identity & RBAC (`SAML`/`OIDC` SSO claims, `SCIM 2.0` user/group sync, `admin` / `developer` / `auditor` RBAC)
  2. Centralized Supply Chain & Sandbox Policy (`MXC` enforcement, egress domain allowlists, signed `.mcpb`/`SKILL.md` allowlist)
  3. Tamper-Evident Hash-Chained Audit Archive (`DurableEventLog` + `OTel` span ingestion)
  4. Team Budget Caps & Centralized Egress Key Proxy (zero real API keys on endpoints)
  5. Cloud Heartbeat & Webhook Automation Scheduler (GitHub PR / alert webhooks / cron)
