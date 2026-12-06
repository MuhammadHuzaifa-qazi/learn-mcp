# TENANCY.md — Multi-Tenant Architecture & Isolation Decision Record

**Server:** `learn-mcp-step-07` (`step-07-multi-tenancy`)  
**Client:** Stockroom (AI-native sales back office serving many small distributors and enterprise retailers from a single Cloudflare Workers deployment)

---

## 1. Context & Stockroom's Business Requirement

Stockroom operates a single remote MCP deployment (`/mcp`) on Cloudflare Workers that serves two distinct customer segments simultaneously:

1. **Hundreds of small and mid-sized distributors** on a standard shared subscription plan where low marginal cost, instant self-serve onboarding, and zero-touch schema rollouts matter most.
2. **Large enterprise retailers** whose procurement, legal, and compliance teams mandate physical database separation (dedicated database storage, isolated compute/connection pools, independent point-in-time recovery, and optional organization-bound OIDC single sign-on) while still connecting to the exact same `https://learn-mcp-step-07.<subdomain>.workers.dev/mcp` connector URL in Claude and ChatGPT.

A single cross-tenant leak—whether through a missing SQL `WHERE` clause, a shared Workers KV cache key, a pooled Hyperdrive connection carrying a stale session setting, a guessed order or note URI, a stale JWT from a removed employee, or a prompt-injected tool argument naming another `org_id`—is a contract-ending failure.

---

## 2. Comparison of the Three Multi-Tenant Isolation Models

| Dimension | 1. Shared Schema + Row-Level Security (*Pool*) | 2. Schema per Tenant (*Bridge*, `tenant_<id>.*`) | 3. Dedicated Database / Neon Project per Tenant (*Silo*) |
| --- | --- | --- | --- |
| **Data Isolation** | Logical row-level boundary inside shared tables (`public.*`). Enforced deterministically in PostgreSQL via `ENABLE` + `FORCE ROW LEVEL SECURITY` (`org_id = current_setting('app.tenant_id', true)`), a `NOBYPASSRLS` connector role (`stockroom_app`), composite `(org_id, ...)` primary/foreign keys, and defense-in-depth `WHERE org_id = $1` predicates. | Namespace boundary inside one PostgreSQL database (`SET LOCAL search_path = tenant_x`). Stronger against accidental missing `WHERE` clauses, **weaker** if connection pooling leaks `search_path` or a cross-schema query qualifies another schema name. Catalog bloat grows past ~500–1,000 tenants (`pg_class`, `pg_attribute`). | Physical database (or separate Neon project) boundary (`stockroom_enterprise`). Separate catalogs, files/pages, Hyperdrive pool, and credentials. Even a catastrophic SQL bug inside a transaction cannot read rows that physically reside in another database. |
| **Infrastructure Cost** | **Lowest ($0 marginal cost per new tenant).** Hundreds of small distributors share one Neon compute/branch and one Cloudflare Hyperdrive pool. Instant sign-up with zero infrastructure provisioning. | **Low-to-Medium.** One Neon compute, but PostgreSQL shared-catalog memory, connection cache metadata, and DDL lock contention grow linearly with tenant count. | **Highest.** Each silo requires its own database + Hyperdrive configuration (or separate Neon branch/project compute). Economical for high-ACV enterprise contracts; wasteful for $29/mo small distributors. |
| **Schema Migrations** | **Simplest (`O(1)` migration run).** One numbered migration transaction updates `public.*` for all shared tenants atomically. | **Hardest at scale (`O(N)` schemas inside one catalog).** Every DDL migration loops across `N` schemas, taking catalog locks and risking partial rollout if schema #312 fails. | **Moderate (`O(K)` enterprise silos + 1 shared pool).** Automated via a multi-database migration runner (`npm run db:migrate:all`) that applies identical numbered SQL files (`0001`–`0007`) and checksum verification to the shared DB and every dedicated enterprise DB in one command. |
| **Noisy Neighbours** | **Shared compute & pool.** One tenant running heavy analytics or bulk imports competes for connections and CPU/IO unless contained by per-company rate/page limits (`limit <= 25`) and cursor pagination. | **Still shared compute & WAL.** Separate schemas sit on the exact same PostgreSQL instance, buffer cache, and WAL writer—offers zero noisy-neighbour protection over Pool. | **Strong isolation.** Dedicated Hyperdrive pool (and optional dedicated Neon project/compute) isolates enterprise workloads from shared-pool traffic spikes and vice versa. |
| **Backups & Point-in-Time Restore (PITR)** | **Coupled.** Restoring a Neon branch to 10 minutes ago rolls back *all* shared tenants unless tenant rows are exported/re-imported selectively by `org_id`. | **Still coupled at the WAL/branch level.** Neon PITR operates per branch/project, not per PostgreSQL schema, though `pg_dump --schema` simplifies logical per-tenant export. | **Independent.** A dedicated database (or dedicated Neon branch/project) can be backed up, exported, audited, or restored for one enterprise customer without touching shared distributors. |
| **Compliance & Data Residency** | Sufficient for standard B2B SaaS when paired with forced RLS, encryption at rest/in transit, and audit logging, **except** where regulations or enterprise security questionnaires forbid co-mingled tables. | Rarely satisfies strict "dedicated database / physical segregation" clauses because system catalogs, WAL, and storage pages remain shared. | **Gold standard for enterprise & regulated tenants.** Satisfies contractual physical-segregation mandates, custom retention/offboarding destruction, and region-pinned Neon projects when data residency is required. |

---

## 3. Stockroom's Decision: Tiered Hybrid Architecture (`shared` + `enterprise`)

We **reject Schema-per-Tenant** because it combines the operational pain of `O(N)` migrations and catalog bloat with none of the noisy-neighbour, WAL/PITR, or compliance wins of a dedicated database.

Instead, `learn-mcp-step-07` implements a **two-tier hybrid architecture behind a single Tenant Router**:

1. **`shared` Tier (Default for Small/Mid-Sized Distributors):**
   - Provisioned automatically at zero marginal cost whenever a new organization is created in D1 (`tenants.tier = 'shared'`, `tenants.database_binding = 'HYPERDRIVE'`).
   - Queries route through Cloudflare Hyperdrive (`env.HYPERDRIVE`, query caching **disabled**) to the shared Neon database (`neondb`) as the least-privilege `stockroom_app` (`NOBYPASSRLS`) role.
   - Every transaction executes `SELECT set_config('app.tenant_id', $1, true)` inside `BEGIN ... COMMIT`, enforcing `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK`) across every `public` and `staging` table.

2. **`enterprise` Tier (Dedicated Silo for Large Retailers):**
   - Registered in the D1 `tenants` directory with `tier = 'enterprise'` and `database_binding = 'HYPERDRIVE_ENTERPRISE'`.
   - Queries route through a **separate Cloudflare Hyperdrive configuration** (`env.HYPERDRIVE_ENTERPRISE`, query caching **disabled**) pointing at the retailer's own **dedicated Neon PostgreSQL database** (`stockroom_enterprise`).
   - **Defense-in-Depth & Zero Drift:** `npm run db:migrate:all` applies the **exact same numbered migrations (`0001`–`0007`)**—including `stockroom_app` (`NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY`—to both `neondb` and `stockroom_enterprise`.
   - **Tier-Blind Application Code:** Tools, resources, and prompts receive a `TenantContext` (`{ orgId, userId, role, tier, ... }`) and call `withTenantDb(env, ctx, fn)`. No tool handler inspects `ctx.tier` or imports a Hyperdrive binding directly.

---

## 4. Complete Tenant Context & Data-Surface Map

Every `/mcp` request passes through **one single authority gate** before any MCP primitive runs:

1. **OAuth 2.1 JWT Verification (`requireMcpAuth`):** Verifies JWT signature against local JWKS, issuer, `azp`, expiry, and RFC 8707 audience (`<origin>/mcp`).
2. **Per-Request Live Authority Resolution (`resolveTenantContext` in `src/tenant.ts`):**
   - Extracts `userId` (`sub`) and `orgId` (`org_id`) **exclusively from the verified JWT**—never from headers, query parameters, cookies, or tool arguments.
   - Queries D1 (`member` + `organization` + `user` + `LEFT JOIN tenants`) on **every single request** to confirm:
     - The organization exists and `tenants.status = 'active'` (closed companies fail `403` immediately).
     - The user is **currently** a member of `orgId` (removed members lose access on their very next call, closing the 10-minute JWT TTL gap from Book Lesson 18.14).
     - The user's **live** `role` (`admin` or `member`) is freshly loaded (demoted admins lose admin tool privileges on their very next call).
     - The company's `tier` (`shared` | `enterprise`) and `databaseBinding` (`HYPERDRIVE` | `HYPERDRIVE_ENTERPRISE`) are attached to `TenantContext`.
3. **Input Boundary Guard (`assertNoTenantOverrideArgs` + Zod `.strict()`):**
   - Zero tool or prompt schemas accept `org_id`, `orgId`, `organizationId`, `tenantId`, `user_id`, or `userId`.
   - Every tool uses `z.strictObject(...)` (`additionalProperties: false`), and incoming JSON-RPC `tools/call` and `prompts/get` payloads are inspected before dispatch so any model or caller attempting to pass a company or user identifier in arguments is deterministically rejected.

| Server Surface | Primitives / Keys | How `TenantContext` Isolates Company Data |
| --- | --- | --- |
| **Sales & Schema Tools (Neon via Tenant Router)** | `list_orders`, `get_order`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs` | Routed via `withTenantDb(env, ctx, fn)` to `HYPERDRIVE` (`shared`) or `HYPERDRIVE_ENTERPRISE` (`enterprise`). Opens a transaction, sets `app.tenant_id = ctx.orgId` locally (`is_local = true`), runs parameterized SQL with explicit `WHERE org_id = $1`, and enforces `FORCE ROW LEVEL SECURITY` as `stockroom_app` (`NOBYPASSRLS`). Cross-tenant and missing IDs return identical `"not found"` messages. |
| **Company & Settings Tools (Neon + KV + D1)** | `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `list_company_members` (admin), `invite_member` (admin), `remove_member` (admin) | `get_company_settings` / `update_company_settings` store rows in `public.company_settings` (under forced RLS) and cache JSON in `env.TENANT_KV` strictly under `tenantKey(ctx, "settings")` (`org:<orgId>:settings`), deleting the KV entry on update. Admin tools check live `ctx.role === "admin"` and return explicit `403 Forbidden` tool errors for `member` callers. Member tools write via Better Auth's database adapter scoped strictly to `ctx.orgId`. |
| **Account Note Tools (Workers KV)** | `create_note`, `get_note` | Keys are constructed exclusively via `tenantKey(ctx, "user", ctx.userId, "note", noteId)` (`org:<orgId>:user:<userId>:note:<id>`). Guessed cross-tenant note IDs never resolve to another company's KV prefix. |
| **MCP Resources** | `order://{orderId}`, `note://{id}`, `stockroom://company/settings` | Registered per-request with `ctx` in closure. `order://{orderId}` queries `withTenantDb(env, ctx, ...)` and throws `ResourceNotFoundError` on cross-tenant IDs; `note://{id}` lists/reads strictly under `tenantKeyPrefix(ctx, "user", ctx.userId, "note")`; `stockroom://company/settings` returns only `ctx.orgId`'s settings. |
| **MCP Prompts** | `executive_sales_briefing`, `summarize_account_notes` | Bound to `ctx.orgName` / `ctx.orgId` from the verified token; accept only benign filter strings (`period`, `tag`) and reject any `org_id`/`user_id` override arguments. |
| **Workers KV Cache & Storage (`env.TENANT_KV`)** | `org:<orgId>:settings`, `org:<orgId>:user:<userId>:note:<noteId>` | Built solely through `tenantKey(ctx, ...parts)` and `tenantKeyPrefix(ctx, ...parts)`, which reject empty segments, colons (`:`), whitespace, and `..` traversal so one tenant can never collide with or scan another's prefix. |
| **Future Primitives (Steps 11–16)** | `tenantObjectName(ctx)`, `TenantEnvelope`, `verifyTenantEnvelope(db, env)` | `tenantObjectName(ctx)` produces `org:<orgId>:user:<userId>` (or `org:<orgId>` for company scope) for Durable Objects. `TenantEnvelope` carries `{ orgId, userId, requestId }` on Queues, Workflows, Tasks, and Events, paired with `verifyTenantEnvelope()` to re-check live membership/role before side effects. |
| **Structured Logs & Errors** | `[mcp-audit]` / `[postgres-client]` | Logs include `{ requestId, orgId, userId, tier, action }` metadata only—never raw SQL errors, row payloads, tokens, or connection strings (Book Lessons 18.12 & 19.10). |

---

## 5. Company Lifecycle, Switching & Invitation Security Limit

1. **Creating & Provisioning:** First sign-up creates a personal company (`shared` tier) as `admin`. Enterprise companies are registered in `tenants` with `tier = 'enterprise'` and `database_binding = 'HYPERDRIVE_ENTERPRISE'`.
2. **Switching Companies (Reconnect Only):** A token speaks for **one company** (`org_id` claim) for its entire lifetime. There is **no `switch_company` tool** (Book Lesson 18.10). `list_my_companies` shows every active company the caller belongs to and instructs them to reconnect in Claude/ChatGPT; on reconnect, `/consent` displays the verified company selector (`selectAccount`) without redirect loops on deployed HTTPS Workers.
3. **Inviting & Accepting (`invite_member` + `/accept-invitation`) — No-Email Security Limit:**
   - Better Auth's built-in `/api/auth/organization/invite-member` endpoint expects a browser session cookie rather than an MCP OAuth bearer token. Therefore, `invite_member` checks `ctx.role === "admin"` against live D1 state and writes the pending `"invitation"` row through Better Auth's database adapter (`(await auth.$context).adapter`), returning a signed-in acceptance link (`/accept-invitation?id=<invitationId>`).
   - **Documented Security Limit (No Outbound Email):** Because this bootcamp Worker sends no outbound email, possessing an invitation URL does **not** by itself prove ownership of the invited mailbox. If unverified self-signups could accept invitations, an attacker who learned or guessed a pending invite for `cfo@retailer.com` could pre-register `cfo@retailer.com` with a password before the real CFO signed up and hijack membership in that company. To close this vector, `/accept-invitation` accepts a pending, unexpired invitation **only** when:
     1. The user is signed in with a valid Better Auth browser session on the Worker origin,
     2. `session.user.email` matches `invitation.email` case-insensitively, **and**
     3. `session.user.emailVerified === true` (for example via a verified corporate OIDC SSO provider or verified account provisioning). Unverified self-signup accounts are refused with an explicit `403` explanation.
4. **Removing Members & Demoting Admins (`remove_member`):**
   - `remove_member` accepts the target member's `email` (never a `user_id` tool input), verifies `ctx.role === "admin"`, prevents removing the last admin of a company, deletes the `"member"` record through Better Auth's adapter, and clears `activeOrganizationId` on any sessions pointing to `ctx.orgId`.
   - Because `resolveTenantContext` checks D1 on every `/mcp` call, the removed user's still-unexpired OAuth JWT is refused with `403 Forbidden` on their **very next request**.
5. **Closing a Company (`closeCompany`):**
   - Marks `tenants.status = 'closed'`, expires pending invitations, and purges all KV entries under `org:<orgId>:*`. Any subsequent `/mcp` call with a token for that `org_id` immediately fails `resolveTenantContext` with `403 Forbidden`.

---

## 6. Per-Company OIDC Single Sign-On (`@better-auth/sso`) vs Step 04 SSO

- **How Step 04 SSO works (Global Social Sign-In):** A single global OAuth/OIDC provider (such as "Sign in with Google/GitHub") is configured at the server level. Anyone with any Google account can sign in, and the server has no cryptographic link between that identity provider and a specific customer organization—falling back to creating a personal company unless manually invited. Trusting an email domain alone (`@retailer.com`) without tying it to the tenant's own IdP risks domain-claim confusion if an upstream IdP allows unverified alias emails.
- **How Step 07 Per-Company OIDC SSO works (`@better-auth/sso`):** Each enterprise organization registers its own OIDC issuer/client configuration in the `ssoProvider` table with `organizationId` pinned to that company's `org_id` (`sso({ organizationProvisioning: { enabled: true, defaultRole: "member" } })`). When an employee signs in through their company's OIDC provider (`providerId` bound to `org_enterprise`), Better Auth verifies the IdP's ID token and automatically provisions (or confirms) their membership in **that exact organization** with the `member` role (`emailVerified = true`), never granting `admin` automatically.
- **When a Person Belongs to Two Companies:** A consultant or executive may belong to both their own consultancy (`shared` tier, `admin`) and an enterprise retailer (`enterprise` tier, `member` via OIDC or accepted invitation). Signing in establishes their identity (`user.id`), while connecting an MCP client always routes through `/consent`, which lists every active organization they belong to. Selecting Company A mints an OAuth token with `org_id = CompanyA`; reconnecting and selecting Company B mints a separate OAuth token with `org_id = CompanyB`. Neither connection can ever see or mutate the other company's data.

---

## 7. Cross-Tenant Isolation Test Results (`test/tenancy/`)

Executed via `npm test` inside the Cloudflare Workers runtime (`@cloudflare/vitest-plugin`) against real Neon PostgreSQL databases (`neondb` shared pool + `stockroom_enterprise` dedicated silo) as the `stockroom_app` (`NOBYPASSRLS`) role:

| Attack / Isolation Vector Tested | Setup | Expected Outcome | Result |
| --- | --- | --- | --- |
| **Tenant helper unit guarantees** | `tenantKey`, `tenantKeyPrefix`, `tenantObjectName`, `TenantEnvelope`, colon/traversal injection | Deterministic `org:<orgId>:...` scoping; malformed/injected IDs throw | PASS |
| **No `org_id` / `user_id` tool inputs + override rejection** | Inspect all `tools/list` & `prompts/list` schemas; call tools/prompts with `org_id` / `orgId` / `user_id` / `userId` pointing at Company B | Zero schemas accept tenant/user IDs; strict validation & boundary guard reject overrides | PASS |
| **Tiered routing (`shared` vs `enterprise` dedicated DB)** | Company A (`shared` -> `HYPERDRIVE` -> `neondb`) & Company B (`enterprise` -> `HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`) | Each company reaches its assigned physical database (`describe_schema.databaseName`); zero cross-visibility across all 7 sales tools | PASS |
| **Guessed cross-tenant Order IDs (Tool & Resource)** | Company A calls `get_order`, `list_orders`, `create_order` (foreign customer/product), and `resources/read` (`order://<CompanyB_OrderId>`) | Identical `"not found"` / `ResourceNotFoundError`; zero rows leaked | PASS |
| **Guessed cross-tenant Note IDs & Resource URIs** | Company B creates KV note; Company A calls `get_note(noteB)` and `resources/read` (`note://<noteB>`) and `resources/list` | Refused (`not found` / `ResourceNotFoundError`); `resources/list` shows only Company A's notes | PASS |
| **Workers KV Settings Cache Isolation & Invalidation** | Both companies call `get_company_settings` & `update_company_settings`; inspect `env.TENANT_KV` keys | Stored strictly under `org:<orgA>:settings` and `org:<orgB>:settings`; update clears only caller's cache key | PASS |
| **Planted Bug: SQL Query with `WHERE` Clause Removed** | Execute `SELECT org_id, order_id FROM public.orders` (no `WHERE` clause!) inside `withTenantDb` as Company A (`shared`) and Company B (`enterprise`) | Forced RLS (`stockroom_app` `NOBYPASSRLS`) blocks cross-tenant rows in `shared`, physical DB silo + RLS blocks in `enterprise`, AND `withOrgIdQueryAudit` fails the un-scoped SQL | PASS |
| **Prompt Isolation** | Call `executive_sales_briefing` & `summarize_account_notes` as Company A, plus attempt `org_id` injection | Output references only Company A; override arg rejected | PASS |
| **Unauthorized Company Switch Attempt** | Company A user calls `POST /api/auth/organization/set-active` with Company B's `orgId` during `/consent` | Refused (`403` / not a member); issued token never carries Company B's `org_id` | PASS |
| **Multi-Company Reconnect Picker (No Deployed Loop)** | User belonging to both Company A (`shared`) and Company B (`enterprise`) connects, picks A, reconnects with existing session cookie, picks B, reconnects and picks A | Zero redirect loops; each token carries the chosen `org_id` and routes to `neondb` vs `stockroom_enterprise` respectively | PASS |
| **Member vs Admin Role Enforcement & Live Demotion** | Member calls `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`; Admin is demoted in D1 and re-uses existing JWT | All admin tools return `403 Forbidden` immediately on next call without waiting for JWT expiry | PASS |
| **Invitation Verification Limit & Immediate Member Removal** | Unverified or wrong-email user attempts `/accept-invitation` (refused); verified matching user accepts -> calls `/mcp` (200) -> Admin calls `remove_member` -> removed user calls `/mcp` with existing JWT | Unverified/mismatched email refused (`403`); removed member loses `/mcp` access (`403 Forbidden`) on the very next call | PASS |
| **Closing a Company (`closeCompany`)** | Close Company C; replay previously minted valid OAuth JWT against `/mcp` | Immediately refused (`403 Forbidden`) and `org:<orgC>:*` KV keys purged | PASS |
