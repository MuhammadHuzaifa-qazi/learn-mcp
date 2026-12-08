Live MCP server URL: `https://learn-mcp-step-13.muhammadhuzaifa1.workers.dev/mcp`

# Step 13 Notes — Durable Jobs with Cloudflare Workflows

## What I Built

- **Isolated Step 13 Worker (`learn-mcp-step-13`)** in `step-13-cloudflare-workflows/`, copied from Step 12 with its own D1 sign-in database (`learn-mcp-step-13-auth`), KV namespace (`learn-mcp-step-13-tenant-kv`), Neon branches (`step-13-dev` and `step-13`), Hyperdrive configs (`learn-mcp-step-13-neon` / `learn-mcp-step-13-enterprise`) and step-scoped Queues.
- **Cloudflare Workflow binding (`wrangler.jsonc`):**
  - `SALES_REPORT_WORKFLOW` → `learn-mcp-step-13-generate-sales-report` → `GenerateSalesReportWorkflow`.
- **Neon Migration (`db/migrations/0012_sales_reports.sql`):**
  - Added `public.sales_reports` keyed by `(org_id, report_id)` under forced Row-Level Security, with least-privilege grants for `stockroom_app` (`NOBYPASSRLS`).
  - The row stores the run's status, current step, page/order progress, the compact report JSON, the approval decision and any refusal/error reason, so a status tool can answer without replaying the Workflow's saved steps.
- **Workflow class (`src/sales-report-workflow.ts`):**
  1. `create-report-row` — idempotent insert of the run.
  2. `read-sales-page-1…N` — keyset pages of paid/shipped orders for one year (200 orders per page, at most 40 pages), each page aggregated by month, product and customer inside SQL.
  3. `merge-page-totals` — pure merge of the page aggregates, so a replay gives the same totals.
  4. `save-report-totals` — writes the finished report and moves the run to `awaiting_approval`.
  5. `wait-for-manager-approval` — `step.waitForEvent` for up to 2 days; a timeout marks the run `expired` instead of failing it.
  6. `verify-approval-authority` — re-checks in D1 that the approver is still an admin and the starter is still a member.
  7. `publish-report` — re-checks authority again immediately before publishing.
- **MCP tools (`src/server.ts` & `src/sales-reports.ts`):**
  - `start_sales_report(year)`: resolves the company currency, creates the report row, starts the Workflow with the verified tenant envelope and returns the `reportId` straight away.
  - `get_report_status(reportId)`: read-only; returns the Workflow status, current step, progress, any refusal/error reason and, once built, a short monthly/product/customer summary. A report ID from another company returns "not found".
  - `approve_report(reportId, approve, note?)`: admin-only; records the decision and sends the `report-approval` event to that run.
- **Authority at run time (`src/sales-reports.ts`):** every data step calls `verifyTenantEnvelope` and a removed/demoted user stops the run with a clear `refused` reason. No tool accepts an `org_id`/`user_id`.

## Why the Steps Are Safe to Retry

- Reads only (page queries) are naturally repeatable and never double-write.
- `create-report-row` uses `ON CONFLICT (org_id, report_id) DO NOTHING`.
- `publish-report` updates only rows still in `awaiting_approval`, so a retried publish cannot publish twice.
- The report ID is the Workflow instance ID, so a status read finds both the Neon row and the instance.

## Verification

- `npm run typecheck`: passed.
- `npx vitest run test/workflows/sales-report.test.ts`: happy path publishes after an admin approval; another company can neither read nor approve the run; a demoted approver is refused at publish time; a retried save step still writes exactly one report row.
- Re-ran the tenant-isolation suite: all tools listed, no forbidden `org_id`/`user_id` inputs, cross-company reads refused.

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C

## Reflection

- **What I learned:** I learned how Cloudflare Workflows run durable, retryable steps asynchronously and how an MCP tool can return a report ID immediately while the workflow continues processing.
- **What was hard and how I got past it:** The deployed MCP endpoint returned HTTP 500 because `BETTER_AUTH_SECRET` was missing and was initially uploaded under the wrong name. I generated a fresh secret, uploaded it as `BETTER_AUTH_SECRET`, and verified that OAuth discovery now returns 200 and unauthenticated MCP requests correctly return 401.
- **What I will learn next on my own:** I will learn how to complete the OAuth sign-in flow in Claude and ChatGPT, approve a generated report, and inspect workflow retries and tenant-authority checks during a real long-running run.
