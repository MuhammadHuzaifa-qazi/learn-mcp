https://learn-mcp-step-07.muhammadhuzaifa.workers.dev/mcp

# Step 07 Notes — Multi-Tenant MCP Servers and Databases

## What Was Built

1. **Isolation Decision Record ([TENANCY.md](./TENANCY.md)):**
   - Compared **Shared Schema + Row-Level Security (Pool)**, **Schema per Tenant (Bridge)**, and **Dedicated Database per Tenant (Silo)** across isolation, cost, migrations, noisy neighbours, backups/PITR, and compliance.
   - Adopted a tiered hybrid architecture: `shared` tier (`HYPERDRIVE` -> shared Neon `neondb` with forced RLS) by default for small distributors, and `enterprise` tier (`HYPERDRIVE_ENTERPRISE` -> dedicated Neon `stockroom_enterprise` database with the exact same numbered migrations and forced RLS) for large enterprise retailers.
2. **Central Per-Request Tenant Context & Scoped Helpers (`src/tenant.ts`):**
   - `resolveTenantContext` resolves `{ orgId, userId, role, tier }` once per `/mcp` request exclusively from the verified OAuth 2.1 JWT (`sub` + `org_id`) and re-checks live D1 membership, role, and active tenant status on every call.
   - Added reusable tenant-scoped helpers `tenantKey(ctx, ...parts)` (`org:<orgId>:...`), `tenantKeyPrefix(ctx, ...parts)`, `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>` or `org:<orgId>`), and `TenantEnvelope` (`{ orgId, userId, requestId }`) + `verifyTenantEnvelope(db, envelope)`.
   - Zero tools or prompts accept `org_id` or `user_id`, enforced via `z.strictObject(...)` schemas and JSON-RPC argument inspection.
3. **Tier-Blind Tenant Router & Multi-DB Migrations (`src/tenant-router.ts`, `scripts/migrate.ts`):**
   - Added the D1 `tenants` routing table (`org_id`, `tier`, `database_binding`, `status`) and `createTenantRouter(env, ctx)` so tools, resources, and prompts execute SQL without knowing which tier serves the caller.
   - Added `npm run db:migrate:all` to create (if needed) and migrate both `neondb` and `stockroom_enterprise` (`0001`–`0007`) and configure `stockroom_app` (`NOBYPASSRLS`) in one run.
4. **Company Settings, Members, Invitations & Per-Company OIDC SSO:**
   - Added `list_my_companies` (instructing reconnect on `/consent` to switch companies; no `switch_company` tool), `get_company_settings`, and admin-only `update_company_settings` backed by `public.company_settings` (forced RLS) and cached in Workers KV under `tenantKey(ctx, "settings")` (`org:<orgId>:settings`), evicting the cache key on update.
   - Added admin-only `invite_member` and `remove_member` writing through Better Auth's database adapter (`(await auth.$context).adapter`), plus the signed-in `/accept-invitation` page requiring a verified matching email, and `@better-auth/sso` organization-linked OIDC SSO.
5. **Cross-Tenant Isolation Suite (`test/tenancy/multi-tenancy.test.ts`):**
   - Tested a `shared`-tier company, a co-located `shared` neighbour, and a dedicated `enterprise`-tier company across guessed order IDs, `order://` and `note://` resource URIs, KV cache keys, injected `org_id` arguments, unauthorized company switching, loop-free multi-company reconnects, live admin demotion, immediate member removal, company closure, and a planted `WHERE`-less SQL bug.

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C

## Reflection

- **What I learned:** Making multi-tenancy an architectural boundary—one token-derived `TenantContext` re-verified against live membership on every call, one tier-blind `TenantRouter` routing across shared RLS and dedicated Hyperdrive databases, and `org:<orgId>:...` helpers for KV and future stateful primitives—eliminates entire classes of cross-company bugs before new features are written.
- **What was hard and how I got past it:** Keeping tool handlers completely unaware of whether a company uses the shared pool or a dedicated enterprise database while preventing schema drift required unifying numbered migrations (`npm run db:migrate:all`) across all tenant databases and handling Better Auth invitations safely without outbound email by requiring a signed-in verified matching email on `/accept-invitation`.
- **What I will learn next on my own:** Next I want to study how PostgreSQL `pgvector` HNSW indexes interact with Row-Level Security filtering and selectivity in Step 08 so semantic search stays fast and strictly tenant-isolated without leaking cross-company passages.
