Live MCP server URL: `https://learn-mcp-step-12.muhammadhuzaifa1.workers.dev/mcp`

# Step 12 Notes — Background Work with Queues

## What I Built

- **Isolated Step 12 Worker (`learn-mcp-step-12`)** in `step-12-queues/`, copied from Step 11 with its own D1 sign-in database (`learn-mcp-step-12-auth`), KV namespace (`TENANT_KV`), Neon branch (`step-12`), Hyperdrive configs, and step-scoped Cloudflare Queues.
- **Cloudflare Queues + Dead-Letter Queue (`wrangler.jsonc`):**
  - Producer & main consumer: `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `max_concurrency: 2`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`).
  - DLQ consumer: `learn-mcp-step-12-order-imports-dlq` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 1`, `max_concurrency: 1`) so dead-lettered batches mark their rows `failed` and finalize the import instead of leaving it stuck forever.
- **Neon Migration (`db/migrations/0011_bulk_order_imports.sql`):**
  - Added `public.imports` and `public.import_row_results` under forced Row-Level Security (`current_setting('app.tenant_id', true)`) with least-privilege grants to `stockroom_app` (`NOBYPASSRLS`).
  - Added nullable `(import_id, import_row_number)` columns and a partial unique index on `public.orders` so at-least-once queue deliveries never create duplicate orders.
- **MCP Tools (`src/server.ts` & `src/order-imports.ts`):**
  - `bulk_import_orders`: Admin-only, rate-limited tool that validates CSV headers (`customer_id,product_id,quantity,order_date,status`, optional `unit_price`) and size limits (256 KB / 2,000 rows), records a `queued` import in Neon, splits rows into batches of 50 wrapped in the verified `TenantEnvelope` (`{ orgId, userId, requestId }`), and returns `importId` immediately.
  - `get_import_status`: Read-only tool strictly scoped to the signed-in user's own imports in their verified company (`org_id` + RLS + `user_id`), returning progress counts, grouped failure summaries, and up to 20 sample failed rows to keep responses compact.
- **Safe Queue Consumer (`src/index.ts` & `src/order-imports.ts`):**
  - Re-verifies live membership and `admin` role in D1 via `verifyTenantEnvelope()` at run time before writing any batch; if a user is removed or demoted mid-import, remaining batches are refused and the import is marked `refused` with a clear reason.
  - Classifies errors: transient DB/network/Hyperdrive/deadlock errors retry with backoff (falling back to the DLQ after 3 retries), while bad CSV row data and authorization refusals are never retried.

## Looking Ahead: MCP File Uploads (`experimental-ext-file-uploads`)

Currently `bulk_import_orders` accepts CSV text inside the tool argument, which passes through the model's context window and must stay capped at 256 KB / 2,000 rows. Once Claude and ChatGPT support the MCP File Uploads extension, `bulk_import_orders` can switch to returning a short-lived pre-signed upload URL to Cloudflare R2 scoped strictly under `org:<orgId>/imports/<importId>.csv`. The client will stream large files directly over HTTPS without burning model tokens, and a lightweight queue producer will read chunks from R2 and fan them out to `learn-mcp-step-12-order-imports`.

## Verification

- `npm run typecheck`: Passed (0 errors).
- `npx vitest run test/queues/order-imports.test.ts`: CSV validation, 50-row batching, transient error classification, duplicate-delivery idempotency, cross-tenant isolation, mid-import user removal, mid-import admin demotion, and DLQ finalization tests verified.

## Reflection

*(Replace these three lines with your own words before tagging `step-12-done`)*
- **What I learned:** ...
- **What was hard and how I got past it:** ...
- **What I will learn next on my own:** ...
