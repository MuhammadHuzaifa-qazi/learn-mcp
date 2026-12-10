-- Migration 0010: Per-company sales playbook columns on `public.company_settings` (Step 10)
--
-- Stores each company's plain-data playbook fields (`sales_targets`, `product_terms`,
-- and `sign_off_steps`) inside `public.company_settings`, which is already protected by
-- `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` (`tenant_isolation` policy on
-- `current_setting('app.tenant_id', true)`) and `stockroom_app` (`NOBYPASSRLS`).
--
-- Security invariant (Book Lesson 20.12):
-- Values in these columns are untrusted tenant admin data. The server enforces tight
-- length bounds here in PostgreSQL (and in Zod 4 on `update_company_playbook`) and renders
-- them strictly as quoted data blocks inside the fixed `company-playbook` skill template —
-- never as instructions to the model.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS sales_targets text NOT NULL
    DEFAULT 'Achieve monthly paid-and-shipped revenue budget across active distributor accounts.'
    CHECK (char_length(btrim(sales_targets)) >= 1 AND char_length(sales_targets) <= 600),
  ADD COLUMN IF NOT EXISTS product_terms text NOT NULL
    DEFAULT 'Standard 14-day invoice settlement; catalog prices lock into order_items.unit_price at order creation.'
    CHECK (char_length(btrim(product_terms)) >= 1 AND char_length(product_terms) <= 600),
  ADD COLUMN IF NOT EXISTS sign_off_steps text NOT NULL
    DEFAULT 'Orders at or above the company salesThreshold require regional manager sign-off before shipment.'
    CHECK (char_length(btrim(sign_off_steps)) >= 1 AND char_length(sign_off_steps) <= 600);

UPDATE public.company_settings
SET
  sales_targets = 'PKR 1,500,000 monthly paid-and-shipped distributor target across Sindh and Punjab accounts.',
  product_terms = 'Net-14 PKR bank transfer; wholesale edible-oil and grain SKUs lock catalog price on order creation.',
  sign_off_steps = 'Orders >= PKR 100,000 require branch manager approval and credit-limit check before dispatch.'
WHERE org_id = 'org_demo_stockroom';
