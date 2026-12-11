-- Migration 0012: Durable year-end sales reports (Step 13, Cloudflare Workflows)
--
-- One row per `generate_sales_report` Workflow run, keyed by `(org_id, report_id)`.
-- The Workflow instance ID is the same value as `report_id`, so a status tool can
-- look up both the Neon row and the Workflow instance without trusting any
-- company or user ID from tool input.
--
-- Why the row exists at all:
--   1. `WorkflowInstance.status()` returns only `{ status, error, output }` — it
--      does not name the step currently running, so the Workflow persists
--      `current_step`, `pages_processed` and `orders_scanned` here as it moves.
--   2. The final publish step must re-check live authority (Step 7 envelope) and
--      record why a run was refused, expired or failed, hours after the request
--      that started it. That audit trail lives here, under forced RLS.
--
-- `totals` keeps the finished report as compact JSON (monthly, product and
-- customer summaries only — never raw order rows), so the status tool can return
-- a short answer without replaying the Workflow's saved step results.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id                text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  report_id             text        NOT NULL CHECK (char_length(btrim(report_id)) > 0),
  requested_by_user_id  text        NOT NULL CHECK (char_length(btrim(requested_by_user_id)) > 0),
  year                  integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status                text        NOT NULL CHECK (
    status IN (
      'running',
      'awaiting_approval',
      'published',
      'refused',
      'expired',
      'failed'
    )
  ),
  current_step          text        NOT NULL DEFAULT 'queued',
  pages_processed       integer     NOT NULL DEFAULT 0 CHECK (pages_processed >= 0),
  orders_scanned        integer     NOT NULL DEFAULT 0 CHECK (orders_scanned >= 0),
  currency              text        NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  totals                jsonb,
  approval_decision     text        CHECK (
    approval_decision IS NULL OR approval_decision IN ('approved', 'rejected')
  ),
  approval_note         text,
  approved_by_user_id   text,
  refusal_reason        text,
  error_message         text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  completed_at          timestamptz,
  published_at          timestamptz,
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS sales_reports_org_created_idx
  ON public.sales_reports (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sales_reports_org_status_idx
  ON public.sales_reports (org_id, status, updated_at DESC);

-- Enable and force Row-Level Security: even the table owner must set
-- `app.tenant_id` (done per transaction by the Step 7 tenant router) before it
-- can read or write a company's reports.
ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least-privilege DML for `stockroom_app` (`NOBYPASSRLS`) and `TRUNCATE` revocation.
REVOKE ALL ON TABLE public.sales_reports FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sales_reports TO stockroom_app;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.sales_reports FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;
