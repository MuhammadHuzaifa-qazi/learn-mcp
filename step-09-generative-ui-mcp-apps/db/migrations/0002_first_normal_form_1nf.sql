-- Migration 0002: Normalize `staging.flat_sales` to First Normal Form (1NF)
--
-- First Normal Form (1NF) rule:
--   Every cell holds one atomic value (no repeating groups or delimited lists),
--   and every row is uniquely identified by a primary key.
--
-- Exact columns in `staging.flat_sales` that violated 1NF:
--   `product_skus`, `product_names`, `category_codes`, `category_names`,
--   `category_tax_rates`, `quantities`, and `unit_prices` packed multiple
--   semicolon-separated items into one row on sheet rows 3, 10, and 17.
--
-- Fix:
--   Split semicolon-delimited cells in lockstep via `unnest(...) WITH ORDINALITY`
--   so each `(org_id, order_code, product_sku)` becomes its own typed row with
--   numeric `quantity`, `unit_price`, and `category_tax_rate`.

CREATE TABLE staging.sales_1nf (
  org_id            text          NOT NULL,
  order_code        text          NOT NULL,
  product_sku       text          NOT NULL,
  source_sheet_row  integer       NOT NULL,
  item_ordinal      integer       NOT NULL CHECK (item_ordinal > 0),
  order_date        date          NOT NULL,
  order_status      text          NOT NULL CHECK (order_status IN ('pending', 'paid', 'shipped', 'cancelled')),
  customer_code     text          NOT NULL,
  customer_name     text          NOT NULL,
  customer_email    text          NOT NULL,
  customer_city     text          NOT NULL,
  product_name      text          NOT NULL,
  category_code     text          NOT NULL,
  category_name     text          NOT NULL,
  category_tax_rate numeric(5,2)  NOT NULL CHECK (category_tax_rate >= 0 AND category_tax_rate <= 100),
  quantity          integer       NOT NULL CHECK (quantity > 0),
  unit_price        numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_code, product_sku)
);

INSERT INTO staging.sales_1nf (
  org_id, order_code, product_sku, source_sheet_row, item_ordinal,
  order_date, order_status,
  customer_code, customer_name, customer_email, customer_city,
  product_name, category_code, category_name, category_tax_rate,
  quantity, unit_price
)
SELECT
  f.org_id,
  f.order_code,
  btrim(u.sku)                        AS product_sku,
  f.sheet_row_id                      AS source_sheet_row,
  u.ord::integer                      AS item_ordinal,
  f.order_date,
  btrim(f.order_status)               AS order_status,
  btrim(f.customer_code)              AS customer_code,
  btrim(f.customer_name)              AS customer_name,
  lower(btrim(f.customer_email))      AS customer_email,
  btrim(f.customer_city)              AS customer_city,
  btrim(u.prod_name)                  AS product_name,
  btrim(u.cat_code)                   AS category_code,
  btrim(u.cat_name)                   AS category_name,
  btrim(u.cat_tax)::numeric(5,2)      AS category_tax_rate,
  btrim(u.qty)::integer               AS quantity,
  btrim(u.price)::numeric(12,2)       AS unit_price
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_skus, ';'),
  string_to_array(f.product_names, ';'),
  string_to_array(f.category_codes, ';'),
  string_to_array(f.category_names, ';'),
  string_to_array(f.category_tax_rates, ';'),
  string_to_array(f.quantities, ';'),
  string_to_array(f.unit_prices, ';')
) WITH ORDINALITY AS u(sku, prod_name, cat_code, cat_name, cat_tax, qty, price, ord);
