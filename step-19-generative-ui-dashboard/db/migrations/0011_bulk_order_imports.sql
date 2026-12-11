-- Migration 0011: Bulk order imports tables and idempotency key (Step 12)
--
-- Supports background CSV bulk order imports driven by Cloudflare Queues:
--   1. `public.imports` tracks each import job's status, row totals, and any
--      runtime authority refusal reason, scoped strictly by `(org_id, import_id)`.
--   2. `public.import_row_results` records the outcome of every processed row
--      keyed by `(org_id, import_id, row_number)` so at-least-once queue
--      deliveries never double-count succeeded or failed rows.
--   3. `public.orders` gains nullable `(import_id, import_row_number)` columns
--      with a partial unique index per company so a retried batch can never
--      create a duplicate order row.
--
-- Both new tables enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`
-- using `current_setting('app.tenant_id', true)` and grant least-privilege DML
-- (no TRUNCATE) to `stockroom_app` (`NOBYPASSRLS`).

CREATE TABLE IF NOT EXISTS public.imports (
  org_id         text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  import_id      text        NOT NULL CHECK (char_length(btrim(import_id)) > 0),
  user_id        text        NOT NULL CHECK (char_length(btrim(user_id)) > 0),
  status         text        NOT NULL CHECK (
    status IN (
      'queued',
      'processing',
      'completed',
      'completed_with_errors',
      'refused',
      'failed'
    )
  ),
  total_rows     integer     NOT NULL CHECK (total_rows >= 0),
  total_batches  integer     NOT NULL CHECK (total_batches >= 0),
  rows_succeeded integer     NOT NULL DEFAULT 0 CHECK (rows_succeeded >= 0),
  rows_failed    integer     NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refusal_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS imports_org_user_created_idx
  ON public.imports (org_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id       text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  import_id    text        NOT NULL CHECK (char_length(btrim(import_id)) > 0),
  row_number   integer     NOT NULL CHECK (row_number >= 1),
  status       text        NOT NULL CHECK (status IN ('succeeded', 'failed')),
  order_id     text,
  error_reason text,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS import_row_results_org_import_status_idx
  ON public.import_row_results (org_id, import_id, status, row_number);

-- Idempotency key columns on `public.orders` for background CSV imports.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id text,
  ADD COLUMN IF NOT EXISTS import_row_number integer;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_import_row_uidx
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL;

-- Enable and force Row-Level Security on both import tables.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_row_results;
CREATE POLICY tenant_isolation ON public.import_row_results
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least-privilege DML for `stockroom_app` (`NOBYPASSRLS`) and `TRUNCATE` revocation.
REVOKE ALL ON TABLE public.imports FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.imports TO stockroom_app;

REVOKE ALL ON TABLE public.import_row_results FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.import_row_results TO stockroom_app;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.imports FROM PUBLIC, stockroom_app, %I',
    current_user
  );
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.import_row_results FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;
