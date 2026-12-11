# Step 19 architecture boundaries

These boundaries keep agent-written changes reviewable and tenant-safe.

1. Only the database adapter/helper modules (`src/db/**`, `src/tenant-router.ts`, `src/order-imports.ts`, `src/production-tools.ts`, `src/query-guard.ts`, `src/sales-queries.ts` and `src/policy-search.ts`) may import the `pg` runtime/client or open a Neon transaction. `src/server.ts`, `src/index.ts` and widgets must use those helpers. Migration scripts are owner-only operational code and are excluded from the Worker boundary.
2. Tools, resources, prompts and widgets must call tenant-scoped helpers; they must not construct raw KV keys or Durable Object names.
3. The verified `TenantContext` is the only source of company and user identity. Tool input schemas must not accept caller-supplied tenant identity fields for selecting data.
4. Secrets and connection strings may be read only by auth/database infrastructure and scripts; they must never be emitted in logs, traces, tool results or screenshots.
5. `src/observability.ts` is the single place for structured request/span logs. Observability fields are identifiers and timings only, not raw arguments or personal data.

The checker is intentionally lexical. It catches the listed import/key/logging mistakes, but it cannot prove runtime authorization, SQL safety, complete data-flow properties or that a model chose the right tool. Those require tests and evals.

