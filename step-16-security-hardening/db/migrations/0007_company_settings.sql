-- Migration 0007: Per-company settings table under forced Row-Level Security (Step 07)
--
-- Stores each tenant's currency, fiscal year start month, and high-value order alert
-- threshold (`sales_threshold`). Cached in Workers KV strictly under `org:<orgId>:settings`
-- (`tenantKey(ctx, "settings")`), with the cache entry evicted on every update.
--
-- Applied identically to both the shared-tier Neon database (`neondb`) and every
-- dedicated enterprise-tier Neon database (`stockroom_enterprise`) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id text PRIMARY KEY CHECK (length(btrim(org_id)) > 0),
  currency text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start text NOT NULL DEFAULT 'July' CHECK (
    fiscal_year_start IN (
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    )
  ),
  sales_threshold numeric(12, 2) NOT NULL DEFAULT 100000.00 CHECK (sales_threshold >= 0),
  updated_by_user_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Enable and force Row-Level Security so neither `stockroom_app` nor the table owner
-- can read or mutate another company's settings without setting `app.tenant_id`.
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least-privilege DML for `stockroom_app` (`NOBYPASSRLS`) and `TRUNCATE` revocation.
REVOKE ALL ON TABLE public.company_settings FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO stockroom_app;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;

-- Seed canonical demo defaults for `org_demo_stockroom` (under transaction-local `app.tenant_id`).
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold)
VALUES ('org_demo_stockroom', 'PKR', 'July', 100000.00)
ON CONFLICT (org_id) DO NOTHING;
