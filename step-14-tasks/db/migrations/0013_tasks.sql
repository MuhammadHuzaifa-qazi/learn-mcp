-- Migration 0013: MCP Tasks lifecycle state (Step 14).
-- The report row is the durable task record; no Worker-memory task registry is used.

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN (
      'running',
      'awaiting_approval',
      'published',
      'refused',
      'expired',
      'failed',
      'cancelled'
    )
  );
