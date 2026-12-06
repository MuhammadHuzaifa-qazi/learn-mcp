-- Migration 0005: Least-privilege connector role (`stockroom_app`) and Lesson 19.10 hardening
--
-- Why this role is created in SQL instead of the Neon Console or API:
--   Roles created through the Neon Console/API automatically join `neon_superuser`,
--   which carries `BYPASSRLS` in Neon and silently skips every Row-Level Security
--   policy. Creating `stockroom_app` in SQL gives it `NOBYPASSRLS`, `NOINHERIT`,
--   `NOCREATEDB`, and `NOCREATEROLE`.
--
-- Password handling (zero secrets in Git):
--   `CREATE ROLE ... LOGIN` without a `PASSWORD` clause leaves `rolpassword` NULL in
--   PostgreSQL, which rejects all password logins until `npm run db:migrate` sets
--   `CONNECTOR_PASSWORD` from git-ignored `.dev.vars`.
--
-- Lesson 19.10 non-RLS leak closures enforced here:
--   1. `stockroom_app` can only `SELECT, INSERT, UPDATE, DELETE` business rows in
--      `public` (and `SELECT` normalization comparison tables in `staging`). It cannot
--      create/alter tables or read `public.schema_migrations`.
--   2. `TRUNCATE` skips RLS in PostgreSQL, so `TRUNCATE` is revoked on all tables from
--      `PUBLIC`, `stockroom_app`, AND the migration owner role itself (`CURRENT_USER`).
--   3. Execute rights on user-defined functions in `public` and `staging` are revoked
--      from `PUBLIC` and `stockroom_app` so no `SECURITY DEFINER` function can be called.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'stockroom_app'
  ) THEN
    CREATE ROLE stockroom_app LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
END
$$;

ALTER ROLE stockroom_app WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;

-- Prevent `PUBLIC` or `stockroom_app` from creating objects in `public` or `staging`.
REVOKE CREATE ON SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON SCHEMA staging FROM PUBLIC, stockroom_app;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Keep migration bookkeeping invisible to `stockroom_app`.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_app;

-- Reset public privileges cleanly before granting explicit least-privilege DML.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA staging FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA staging FROM PUBLIC, stockroom_app;

-- Business tables: read and write rows, never alter schema or truncate.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
TO stockroom_app;

-- Normalization comparison tables from Step 05: read-only for `compare_designs`.
GRANT SELECT ON TABLE
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.products_2nf,
  staging.order_items_2nf
TO stockroom_app;

-- Neither `stockroom_app` nor the table owner (`CURRENT_USER`) may `TRUNCATE` a table
-- (PostgreSQL Row-Level Security does not apply to `TRUNCATE`).
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, stockroom_app, %I',
    current_user
  );
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, stockroom_app, %I',
    current_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app, %I',
    current_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;
