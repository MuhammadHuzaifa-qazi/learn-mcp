-- Migration 0004: Normalize to Third Normal Form (3NF) in `public`
--
-- Third Normal Form (3NF) rule:
--   A table is in 3NF when it is in 2NF and no non-key column depends on another
--   non-key column (no transitive dependencies: every non-key fact depends on the
--   key, the whole key, and nothing but the key).
--
-- Exact columns in 2NF that violated 3NF:
--   1. In `staging.orders_2nf`:
--      `order_code -> customer_code -> (customer_name, customer_email, customer_city)`.
--      `customer_name`, `customer_email`, and `customer_city` describe the customer
--      (`customer_code`), not the order. Keeping them on `orders_2nf` left Tariq
--      Traders with `Karachi` on H1 orders and `Lahore` on H2 orders.
--   2. In `staging.products_2nf`:
--      `product_sku -> category_code -> (category_name, category_tax_rate)`.
--      `category_name` and `category_tax_rate` describe the category, not each
--      individual product.
--
-- Deliberate denormalization ("copy on purpose"):
--   `public.order_items.unit_price` is kept on every order line alongside
--   `public.products.catalog_price`. `unit_price` records the contractual price at
--   the moment of sale (for example `2650.00` for H1 `SKU-OIL-5L` orders before the
--   July increase to `2800.00`), so updating today's catalog price never rewrites
--   historical invoices or past monthly revenue.
--
-- Multi-tenant key discipline (Book lesson 19.7 & Step 06 RLS readiness):
--   Every business table includes `org_id` in its PRIMARY KEY, UNIQUE constraints,
--   and FOREIGN KEYS, making it structurally impossible for any row in Company A
--   to reference a customer, category, product, or order owned by Company B.

CREATE TABLE public.categories (
  org_id       text         NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  category_id  text         NOT NULL CHECK (char_length(btrim(category_id)) > 0),
  name         text         NOT NULL CHECK (char_length(btrim(name)) > 0),
  tax_rate_pct numeric(5,2) NOT NULL DEFAULT 0.00 CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.customers (
  org_id      text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  customer_id text        NOT NULL CHECK (char_length(btrim(customer_id)) > 0),
  name        text        NOT NULL CHECK (char_length(btrim(name)) > 0),
  email       text        NOT NULL CHECK (position('@' in email) > 1),
  city        text        NOT NULL CHECK (char_length(btrim(city)) > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.products (
  org_id        text          NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  product_id    text          NOT NULL CHECK (char_length(btrim(product_id)) > 0),
  sku           text          NOT NULL CHECK (char_length(btrim(sku)) > 0),
  name          text          NOT NULL CHECK (char_length(btrim(name)) > 0),
  category_id   text          NOT NULL,
  catalog_price numeric(12,2) NOT NULL CHECK (catalog_price >= 0),
  active        boolean       NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE public.orders (
  org_id      text        NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  order_id    text        NOT NULL CHECK (char_length(btrim(order_id)) > 0),
  customer_id text        NOT NULL,
  order_date  date        NOT NULL,
  status      text        NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE public.order_items (
  org_id     text          NOT NULL CHECK (char_length(btrim(org_id)) > 0),
  order_id   text          NOT NULL,
  product_id text          NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX products_org_category_idx   ON public.products (org_id, category_id);
CREATE INDEX orders_org_date_idx         ON public.orders (org_id, order_date DESC, order_id DESC);
CREATE INDEX orders_org_customer_idx     ON public.orders (org_id, customer_id);
CREATE INDEX order_items_org_product_idx ON public.order_items (org_id, product_id);

-- 1. Populate `public.categories` (each category stored once per company).
INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
SELECT DISTINCT ON (org_id, category_code)
  org_id,
  category_code AS category_id,
  category_name AS name,
  category_tax_rate AS tax_rate_pct
FROM staging.products_2nf
ORDER BY org_id, category_code;

-- 2. Populate `public.customers` (resolving Tariq Traders' city drift to its
--    latest verified city `Lahore`, stored in exactly one row).
INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
SELECT DISTINCT ON (org_id, customer_code)
  org_id,
  customer_code AS customer_id,
  customer_name AS name,
  customer_email AS email,
  customer_city AS city,
  (order_date::timestamp AT TIME ZONE 'UTC') AS created_at
FROM staging.orders_2nf
ORDER BY org_id, customer_code, order_date DESC, order_code DESC;

-- 3. Populate `public.products` from 2NF products.
INSERT INTO public.products (
  org_id, product_id, sku, name, category_id, catalog_price, active
)
SELECT
  org_id,
  product_sku AS product_id,
  product_sku AS sku,
  product_name AS name,
  category_code AS category_id,
  catalog_price,
  true AS active
FROM staging.products_2nf;

-- 4. Populate `public.orders` referencing `(org_id, customer_id)`.
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, created_at)
SELECT
  org_id,
  order_code AS order_id,
  customer_code AS customer_id,
  order_date,
  order_status AS status,
  (order_date::timestamp AT TIME ZONE 'UTC') AS created_at
FROM staging.orders_2nf;

-- 5. Populate `public.order_items`, preserving historical `unit_price` at sale time.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  org_id,
  order_code AS order_id,
  product_sku AS product_id,
  quantity,
  unit_price
FROM staging.order_items_2nf;

-- 6. Demonstrate that 3NF eliminates the Insert Anomaly:
--    Record a newly onboarded customer with zero orders (`CUST-07` Quetta Bakers)
--    and a newly stocked catalog item with zero sales (`SKU-SAFFRON-50G`), neither
--    of which could exist in `staging.flat_sales` without inventing fake orders.
INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
VALUES (
  'org_demo_stockroom',
  'CUST-07',
  'Quetta Bakers',
  'orders@quettabakers.pk',
  'Quetta',
  '2026-12-01T09:00:00Z'
);

INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active)
VALUES (
  'org_demo_stockroom',
  'SKU-SAFFRON-50G',
  'SKU-SAFFRON-50G',
  'Kashmiri Saffron Tin 50g',
  'CAT-SPICES',
  4500.00,
  true
);
