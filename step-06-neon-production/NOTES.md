Live MCP URL: https://learn-mcp-step-06.muhammadhuzaifa.workers.dev/mcp

Done when: `list_orders`, `get_sales_summary`, and `create_order` work in Claude and ChatGPT through Cloudflare Hyperdrive as a least-privilege `NOBYPASSRLS` role, forced Row-Level Security isolates every company's rows per transaction, and both the Data Matrix and query-level `org_id` checks pass after catching all three planted bugs.

## What I Built in Step 06

1. **Isolated Step 06 Resources**:
   - Copied Step 05 into `step-06-neon-production/` as standalone Worker `learn-mcp-step-06` with its own D1 auth database (`learn-mcp-step-06-auth`), dedicated Neon branches (`step-06` production branched from `step-05`, and `step-06-dev` branched from `step-06`), and Cloudflare Hyperdrive (`learn-mcp-step-06-neon`) so earlier steps remain untouched while graded.
2. **Cloudflare Hyperdrive & Connection Pooling (Query Caching Off)**:
   - Workers answer short, concurrent requests; opening a fresh TCP + TLS + PostgreSQL handshake to Neon on every tool call is slow and exhausts database connection limits under load. Hyperdrive keeps warm pooled connections close to Neon.
   - **Why Hyperdrive query caching is disabled (`--caching-disabled=true`)**: Hyperdrive's query cache keys on the SQL text and parameters, not on the transaction-local `app.tenant_id` setting (`set_config`). If Company A and Company B ran identical SQL text, an enabled query cache could serve Company A's cached rows to Company B.
   - Once Hyperdrive is bound, the deployed Worker holds **zero** database connection strings (`DATABASE_URL` secret removed); only local CLI migration and seed scripts read owner URLs from git-ignored `.dev.vars`.
3. **Least-Privilege SQL Role (`stockroom_app`)**:
   - Created in `db/migrations/0005_connector_role_and_least_privilege.sql` with `LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT` (never in the Neon Console/API, where roles join `neon_superuser` and inherit `BYPASSRLS`).
   - Can only `SELECT, INSERT, UPDATE, DELETE` business rows in `public` and `SELECT` normalization comparison tables in `staging`; cannot alter schema, read `public.schema_migrations`, execute `SECURITY DEFINER` functions, read unsafe views/materialized views, or `TRUNCATE` any table (`TRUNCATE` is revoked from `PUBLIC`, `stockroom_app`, and the table owner role itself).
4. **Production Tools (`list_orders`, `get_sales_summary`, `create_order`)**:
   - `list_orders`: Supports `dateFrom`, `dateTo`, `customer`, `product`, and `status` filters with keyset cursor pagination (`(order_date DESC, order_id DESC)`) so pages stay compact inside the AI client's context window.
   - `get_sales_summary`: Computes window totals and grouped rollups by `month`, `product`, or `customer`, sharing the reviewed SQL helpers behind `answer_business_question`.
   - `create_order`: Validates inputs strictly with Zod 4, verifies customer and active products inside the caller's company (returning byte-for-byte identical `"not found"` message shapes whether an ID is missing or belongs to another company), copies current `catalog_price` into `order_items.unit_price`, and inserts `orders` + `order_items` atomically in one transaction with `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`.
5. **Forced Row-Level Security & `forTenant(ctx, fn)`**:
   - `db/migrations/0006_row_level_security.sql` applies `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on every business and staging table, with `FOR ALL TO PUBLIC` policies enforcing `USING (org_id = current_setting('app.tenant_id', true))` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`.
   - Every Postgres tool runs through `forTenant(ctx, fn)`, which opens `BEGIN`, sets `SELECT set_config('app.tenant_id', $1, true)` from the verified OAuth token's `org_id`, runs the tool's queries, and `COMMIT`s (`ROLLBACK` on error). Because `is_local = true`, the tenant setting never leaks across pooled Hyperdrive connections, and any query outside `forTenant` fails closed (sees 0 rows).

## Which Check Catches Which Planted Bug (Lesson 19.12)

| Planted Bug | Caught by Data Matrix (`stockroom_app` under RLS)? | Caught by Query Check (`withOrgIdQueryAudit` + `BYPASSRLS` run)? | Why |
| --- | --- | --- | --- |
| **Bug 1:** Permissive write policy `WITH CHECK (true)` on a table | **Yes** (`assertTableDataMatrix` fails on cross-tenant `INSERT`) | No (SQL syntax still has `org_id`) | `USING` only filters reads/updates/deletes; `WITH CHECK (true)` lets Company A insert a row carrying Company B's `org_id`, which the Data Matrix's cross-tenant `INSERT` probe immediately catches. |
| **Bug 2:** Query executed outside `forTenant` (or table missing RLS) | **Yes** (fails closed returning 0 rows under RLS; `assertFailsClosedOutsideForTenant` fails immediately if RLS is missing) | No | Without `forTenant`, `current_setting('app.tenant_id', true)` is unset/empty, so forced RLS hides all rows; if RLS were disabled on a table, the fail-closed check catches the exposed rows immediately. |
| **Bug 3:** Tool query missing `WHERE org_id = $1` (run inside `forTenant`) | **No** (cannot catch it!) | **Yes** (caught by both `withOrgIdQueryAudit` and the `BYPASSRLS` execution check) | Inside `forTenant`, PostgreSQL RLS silently filters out other companies' rows for `stockroom_app`, hiding the SQL bug from black-box tests. Inspecting the executed SQL (`assertSqlScopesTenantTables`) and running the query on a `BYPASSRLS` connection exposes the missing `WHERE org_id` filter immediately. |

## How to Run Locally

```bash
cd step-06-neon-production
npm install
npm run auth:migrate:local
npm run db:migrate
npm test
npm run dev
```

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B

## Reflection

- **Learned:** I learned why Cloudflare Hyperdrive query caching must stay disabled when PostgreSQL Row-Level Security relies on transaction-local `set_config('app.tenant_id', $1, true)`, why the app connector role (`stockroom_app`) must be created in SQL with `NOBYPASSRLS` instead of the Neon Console, and why black-box RLS tests (`Data Matrix`) and query-level `org_id` checks (`withOrgIdQueryAudit` + `BYPASSRLS` verification) are both required because RLS hides missing `WHERE org_id` filters until tested without RLS.
- **Hard:** Getting Neon PG 16+ role testing (`neondb_owner` cannot `SET ROLE stockroom_app`), local `wrangler dev` Hyperdrive env loading (`--env-file-if-exists=.dev.vars`), and global vs workspace TypeScript (`tsc --noEmit`) aligned took debugging; testing against real `step-06-dev` Neon branches and syncing `BETTER_AUTH_SECRET` right after `wrangler deploy` resolved every issue cleanly.
- **Next on my own:** Next I want to study multi-tenant red-teaming, cross-tenant security evaluation suites, and adversarial tool-input testing before starting Step 07.
