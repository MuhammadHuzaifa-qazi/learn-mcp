-- Migration 0014: durable MCP Events outbox (Step 15).
-- The outbox is written in the same tenant transaction as the business change.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  sequence_id bigserial PRIMARY KEY,
  org_id text NOT NULL CHECK (length(btrim(org_id)) > 0),
  event_id text NOT NULL UNIQUE CHECK (length(btrim(event_id)) > 0),
  event_name text NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS event_outbox_org_event_cursor_idx
  ON public.event_outbox (org_id, event_name, sequence_id);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL ON TABLE public.event_outbox FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT ON TABLE public.event_outbox TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE public.event_outbox_sequence_id_seq TO stockroom_app;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.event_outbox FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;
