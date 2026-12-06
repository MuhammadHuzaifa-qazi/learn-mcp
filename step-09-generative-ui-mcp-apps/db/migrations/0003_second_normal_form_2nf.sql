-- Migration 0003: Normalize `staging.sales_1nf` to Second Normal Form (2NF)
--
-- Second Normal Form (2NF) rule:
--   A table is in 2NF when it is in 1NF and every non-key column depends on the
--   WHOLE composite primary key — never on only part of that key (no partial
--   functional dependencies).
--
-- Exact columns in `staging.sales_1nf` (key: `(org_id, order_code, product_sku)`)
-- that violated 2NF:
--   1. Partial dependency on `(org_id, order_code)` alone:
--      `order_date`, `order_status`, `customer_code`, `customer_name`,
--      `customer_email`, and `customer_city` describe the order header, not the
--      product on that line.
--   2. Partial dependency on `(org_id, product_sku)` alone:
--      `product_name`, `category_code`, `category_name`, `category_tax_rate`, and
--      current catalog price describe the product, not the order.
--   3. Columns that genuinely depend on the whole `(org_id, order_code, product_sku)`:
--      `quantity` and historical `unit_price` (kept as a copy on purpose so past
--      order totals never change when the catalog price changes).
--
-- Fix:
--   Split `staging.sales_1nf` into `staging.orders_2nf`, `staging.products_2nf`,
--   and `staging.order_items_2nf`. Note that `orders_2nf` still repeats customer
--   details across a customer's orders, and `products_2nf` still repeats category
--   details across products in a category — those transitive dependencies are
--   removed in Migration 0004 (3NF).

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_code     text NOT NULL,
  order_date     date NOT NULL,
  order_status   text NOT NULL CHECK (order_status IN ('pending', 'paid', 'shipped', 'cancelled')),
  customer_code  text NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_code)
);

CREATE TABLE staging.products_2nf (
  org_id            text          NOT NULL,
  product_sku       text          NOT NULL,
  product_name      text          NOT NULL,
  category_code     text          NOT NULL,
  category_name     text          NOT NULL,
  category_tax_rate numeric(5,2)  NOT NULL CHECK (category_tax_rate >= 0 AND category_tax_rate <= 100),
  catalog_price     numeric(12,2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_sku)
);

CREATE TABLE staging.order_items_2nf (
  org_id      text          NOT NULL,
  order_code  text          NOT NULL,
  product_sku text          NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity > 0),
  unit_price  numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_code, product_sku),
  FOREIGN KEY (org_id, order_code) REFERENCES staging.orders_2nf (org_id, order_code) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_sku) REFERENCES staging.products_2nf (org_id, product_sku) ON DELETE RESTRICT
);

INSERT INTO staging.orders_2nf (
  org_id, order_code, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_code)
  org_id, order_code, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_code, source_sheet_row DESC;

-- Resolve product rename & catalog price drift deterministically by taking the
-- most recent observed order row per `(org_id, product_sku)`.
INSERT INTO staging.products_2nf (
  org_id, product_sku, product_name,
  category_code, category_name, category_tax_rate, catalog_price
)
SELECT DISTINCT ON (org_id, product_sku)
  org_id, product_sku, product_name,
  category_code, category_name, category_tax_rate,
  unit_price AS catalog_price
FROM staging.sales_1nf
ORDER BY org_id, product_sku, order_date DESC, source_sheet_row DESC;

INSERT INTO staging.order_items_2nf (
  org_id, order_code, product_sku, quantity, unit_price
)
SELECT
  org_id, order_code, product_sku, quantity, unit_price
FROM staging.sales_1nf;
