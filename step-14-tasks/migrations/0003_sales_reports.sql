-- Step 14: D1-compatible auth-side report index.
-- The authoritative sales_reports data lives in Neon; this table is not used
-- for business queries and exists only to keep the D1 migration chain valid.

create table if not exists "sales_reports" (
  "org_id" text not null,
  "report_id" text not null,
  "requested_by_user_id" text not null,
  "year" integer not null,
  "status" text not null default 'running',
  "current_step" text not null default 'queued',
  "currency" text not null default 'PKR',
  "totals" text,
  "approval_decision" text,
  "approved_by_user_id" text,
  "approval_note" text,
  "refusal_reason" text,
  "error_message" text,
  "created_at" text not null default (datetime('now')),
  "updated_at" text not null default (datetime('now')),
  "published_at" text,

  constraint "sales_reports_pkey" primary key ("org_id", "report_id")
);

-- Index for status lookups by company
create index if not exists "sales_reports_org_id_idx" on "sales_reports" ("org_id");

-- Index for finding reports by status and step
create index if not exists "sales_reports_status_step_idx" on "sales_reports" ("status", "current_step");

-- Comment: This table is the source of truth for all Sales Report Workflow instances.
-- Every step of the GenerateSalesReportWorkflow updates this row under RLS,
-- so a crashed or redeployed Worker can resume from the last saved step.
-- The `totals` column stores aggregated data as JSONB for easy retrieval.
-- Row-level security (step 6) forces `USING (org_id = current_setting('app.tenant_id', true))`
-- on every query, so a report can only be accessed by members of its own company.
