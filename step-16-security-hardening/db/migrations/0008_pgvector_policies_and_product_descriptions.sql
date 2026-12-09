-- Migration 0008: Search by meaning with pgvector (Step 08)
--
-- Adds, inside the SAME Neon database, tables and rules as every other business table:
--   1. `vector` extension (pgvector).
--   2. `public.policy_documents`  one row per company policy document (discounts, returns, ...).
--   3. `public.policy_passages`   one row per RULE, with its document, its line number and a
--                                 `vector(1024)` embedding (`@cf/baai/bge-m3` on Workers AI).
--   4. `public.products.description` + `description_embedding` for "find products by meaning".
--
-- Dimensions: the column type MUST match the embeddings model. bge-m3 returns 1,024 numbers,
-- so `vector(1024)`. A different length makes every INSERT fail loudly (never silent truncation).
--
-- Tenant discipline (identical to migrations 0004 / 0006):
--   * `org_id` is the first column of every primary key and foreign key.
--   * ENABLE + FORCE ROW LEVEL SECURITY with USING and WITH CHECK on
--     `current_setting('app.tenant_id', true)`, applied TO PUBLIC.
--   * `stockroom_app` (NOBYPASSRLS) only gets SELECT/INSERT/UPDATE/DELETE; TRUNCATE is revoked.
--
-- Applied identically to the shared database (`neondb`) and every dedicated enterprise database
-- (`stockroom_enterprise`) by `npm run db:migrate:all`.

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Policy documents ---------------------------------------------------------------------
CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  title       text        NOT NULL CHECK (char_length(btrim(title)) > 0),
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- 2. Policy passages: one row per rule, cited by (document_id, line) ------------------------
CREATE TABLE public.policy_passages (
  org_id      text         NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  document_id text         NOT NULL,
  line        integer      NOT NULL CHECK (line > 0),
  content     text         NOT NULL CHECK (char_length(btrim(content)) > 0),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- 3. Product descriptions + their embeddings -------------------------------------------------
ALTER TABLE public.products
  ADD COLUMN description text,
  ADD COLUMN description_embedding vector(1024);

-- Plain-sentence descriptions for the canonical demo company (copied to new companies by the
-- seed script; each company's embeddings are produced by `npm run embed`).
UPDATE public.products SET description = CASE sku
  WHEN 'SKU-RICE-25KG'    THEN 'Long-grain aged basmati rice in a 25 kilogram sack for restaurants and wholesale kitchens.'
  WHEN 'SKU-OIL-5L'       THEN 'Five litre can of refined cooking oil for frying and everyday kitchen use.'
  WHEN 'SKU-ATTA-10KG'    THEN 'Ten kilogram bag of stone-ground whole wheat flour for making flatbread and chapati.'
  WHEN 'SKU-TEA-900G'     THEN 'Black tea leaves in a 900 gram pouch for brewing strong milky chai.'
  WHEN 'SKU-SUGAR-50KG'   THEN 'Fifty kilogram sack of refined white cane sugar for bakeries and sweet shops.'
  WHEN 'SKU-GHEE-5KG'     THEN 'Five kilogram tin of vegetable ghee for cooking rich curries and sweets.'
  WHEN 'SKU-MASALA-1KG'   THEN 'One kilogram bulk pack of ready-mixed biryani spice blend for catering kitchens.'
  WHEN 'SKU-SAFFRON-50G'  THEN 'Fifty gram tin of premium saffron threads used to flavour and colour rice dishes and desserts.'
  ELSE description
END
WHERE org_id = current_setting('app.tenant_id', true);

-- 4. Forced Row-Level Security on the new tables ----------------------------------------------
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 5. Least-privilege DML for `stockroom_app` and TRUNCATE revocation --------------------------
REVOKE ALL ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents,
  public.policy_passages
TO stockroom_app;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app, %I',
    current_user
  );
END
$$;
