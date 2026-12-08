-- Migration 0001: Load Stockroom's raw sales export into `staging.flat_sales`
--
-- Purpose:
--   Simulates the unnormalized 2026 Excel/CSV sales spreadsheet exported by a
--   distributor before normalization. Every row represents an order line (or,
--   in rows 3, 10, and 17, multiple products packed into one semicolon-separated
--   cell!), repeating customer details, product details, and category tax rates.
--
-- Planted real-world spreadsheet anomalies demonstrated by `compare_designs`:
--   1. 1NF violation (repeating groups in one cell):
--      Sheet rows 3, 10, and 17 pack 2–3 products, categories, quantities, and
--      unit prices into semicolon-delimited strings.
--   2. Update anomaly #1 (customer city drift):
--      `CUST-01` (Tariq Traders, `tariq@tariqtraders.pk`) ordered from `Karachi`
--      in Jan–May 2026 and relocated its main warehouse to `Lahore` in Jul 2026.
--      Historical rows kept `Karachi`, so the flat sheet reports TWO cities for
--      one customer.
--   3. Update anomaly #2 (product rename & catalog price drift):
--      `SKU-OIL-5L` was called `Cooking Oil 5L` (`2650.00`) in H1 and renamed
--      `Premium Cooking Oil 5L` (`2800.00`) in H2, splitting one product across
--      two names in naive flat-table reports.
--   4. Insert anomaly:
--      Because every row requires `order_code` and `order_date`, an unsold catalog
--      item or a newly onboarded customer with zero orders cannot be stored here.
--   5. Delete anomaly:
--      `CUST-06` (Peshawar Mart) placed only one order (`ORD-2026-013`, row 20).
--      Deleting that cancelled/voided order from `flat_sales` erases the customer's
--      name, email, and city completely.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id             text    NOT NULL,
  sheet_row_id       integer NOT NULL CHECK (sheet_row_id > 0),
  order_code         text    NOT NULL,
  order_date         date    NOT NULL,
  order_status       text    NOT NULL,
  customer_code      text    NOT NULL,
  customer_name      text    NOT NULL,
  customer_email     text    NOT NULL,
  customer_city      text    NOT NULL,
  product_skus       text    NOT NULL,
  product_names      text    NOT NULL,
  category_codes     text    NOT NULL,
  category_names     text    NOT NULL,
  category_tax_rates text    NOT NULL,
  quantities         text    NOT NULL,
  unit_prices        text    NOT NULL,
  PRIMARY KEY (org_id, sheet_row_id)
);

CREATE INDEX flat_sales_org_order_idx ON staging.flat_sales (org_id, order_code);

INSERT INTO staging.flat_sales (
  org_id, sheet_row_id, order_code, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city,
  product_skus, product_names, category_codes, category_names, category_tax_rates,
  quantities, unit_prices
) VALUES
  -- January 2026
  ('org_demo_stockroom',  1, 'ORD-2026-001', '2026-01-12', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Karachi',
   'SKU-RICE-25KG', 'Super Kernel Basmati 25kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '10', '7200.00'),
  ('org_demo_stockroom',  2, 'ORD-2026-001', '2026-01-12', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Karachi',
   'SKU-OIL-5L', 'Cooking Oil 5L', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '8', '2650.00'),
  -- 1NF violation #1: two products stuffed into one spreadsheet cell
  ('org_demo_stockroom',  3, 'ORD-2026-002', '2026-01-24', 'paid',
   'CUST-02', 'Al-Noor Superstore', 'buying@alnoorsuper.pk', 'Lahore',
   'SKU-RICE-25KG; SKU-ATTA-10KG',
   'Super Kernel Basmati 25kg; Chakki Whole Wheat Atta 10kg',
   'CAT-GRAINS; CAT-GRAINS',
   'Grains & Staples; Grains & Staples',
   '0.00; 0.00',
   '6; 20', '7200.00; 1450.00'),

  -- February 2026
  ('org_demo_stockroom',  4, 'ORD-2026-003', '2026-02-09', 'paid',
   'CUST-03', 'Margalla Grocers', 'orders@margallagrocers.pk', 'Islamabad',
   'SKU-TEA-900G', 'Danedar Black Tea Pouch 900g', 'CAT-BEV', 'Tea & Beverages', '18.00',
   '15', '1620.00'),
  ('org_demo_stockroom',  5, 'ORD-2026-003', '2026-02-09', 'paid',
   'CUST-03', 'Margalla Grocers', 'orders@margallagrocers.pk', 'Islamabad',
   'SKU-SUGAR-50KG', 'Refined Cane Sugar 50kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '5', '6800.00'),
  ('org_demo_stockroom',  6, 'ORD-2026-004', '2026-02-21', 'shipped',
   'CUST-04', 'Mehran Cash & Carry', 'accounts@mehrancc.pk', 'Karachi',
   'SKU-GHEE-5KG', 'Banaspati Ghee Tin 5kg', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '12', '2750.00'),
  ('org_demo_stockroom',  7, 'ORD-2026-004', '2026-02-21', 'shipped',
   'CUST-04', 'Mehran Cash & Carry', 'accounts@mehrancc.pk', 'Karachi',
   'SKU-MASALA-1KG', 'Biryani Masala Bulk Pack 1kg', 'CAT-SPICES', 'Spices & Condiments', '5.00',
   '10', '1180.00'),

  -- March 2026
  ('org_demo_stockroom',  8, 'ORD-2026-005', '2026-03-14', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Karachi',
   'SKU-SUGAR-50KG', 'Refined Cane Sugar 50kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '8', '6800.00'),
  ('org_demo_stockroom',  9, 'ORD-2026-005', '2026-03-14', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Karachi',
   'SKU-ATTA-10KG', 'Chakki Whole Wheat Atta 10kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '25', '1450.00'),

  -- April 2026
  -- 1NF violation #2: two products in one cell
  ('org_demo_stockroom', 10, 'ORD-2026-006', '2026-04-06', 'paid',
   'CUST-05', 'Chenab Wholesale', 'sales@chenabwholesale.pk', 'Faisalabad',
   'SKU-OIL-5L; SKU-TEA-900G',
   'Cooking Oil 5L; Danedar Black Tea Pouch 900g',
   'CAT-OILS; CAT-BEV',
   'Edible Oils & Ghee; Tea & Beverages',
   '18.00; 18.00',
   '10; 14', '2650.00; 1620.00'),
  ('org_demo_stockroom', 11, 'ORD-2026-007', '2026-04-22', 'cancelled',
   'CUST-02', 'Al-Noor Superstore', 'buying@alnoorsuper.pk', 'Lahore',
   'SKU-GHEE-5KG', 'Banaspati Ghee Tin 5kg', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '6', '2750.00'),

  -- May 2026 (Tariq Traders' last order before relocating from Karachi to Lahore)
  ('org_demo_stockroom', 12, 'ORD-2026-008', '2026-05-11', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Karachi',
   'SKU-RICE-25KG', 'Super Kernel Basmati 25kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '12', '7200.00'),

  -- June 2026
  ('org_demo_stockroom', 13, 'ORD-2026-009', '2026-06-15', 'paid',
   'CUST-03', 'Margalla Grocers', 'orders@margallagrocers.pk', 'Islamabad',
   'SKU-OIL-5L', 'Cooking Oil 5L', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '9', '2650.00'),
  ('org_demo_stockroom', 14, 'ORD-2026-009', '2026-06-15', 'paid',
   'CUST-03', 'Margalla Grocers', 'orders@margallagrocers.pk', 'Islamabad',
   'SKU-MASALA-1KG', 'Biryani Masala Bulk Pack 1kg', 'CAT-SPICES', 'Spices & Condiments', '5.00',
   '16', '1180.00'),

  -- July 2026 (Tariq Traders now recorded in Lahore; SKU-OIL-5L renamed & repriced to 2800.00)
  ('org_demo_stockroom', 15, 'ORD-2026-010', '2026-07-08', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Lahore',
   'SKU-OIL-5L', 'Premium Cooking Oil 5L', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '14', '2800.00'),
  ('org_demo_stockroom', 16, 'ORD-2026-010', '2026-07-08', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Lahore',
   'SKU-TEA-900G', 'Danedar Black Tea Pouch 900g', 'CAT-BEV', 'Tea & Beverages', '18.00',
   '12', '1620.00'),

  -- August 2026
  -- 1NF violation #3: three products packed into one spreadsheet cell
  ('org_demo_stockroom', 17, 'ORD-2026-011', '2026-08-19', 'shipped',
   'CUST-04', 'Mehran Cash & Carry', 'accounts@mehrancc.pk', 'Karachi',
   'SKU-SUGAR-50KG; SKU-MASALA-1KG; SKU-ATTA-10KG',
   'Refined Cane Sugar 50kg; Biryani Masala Bulk Pack 1kg; Chakki Whole Wheat Atta 10kg',
   'CAT-GRAINS; CAT-SPICES; CAT-GRAINS',
   'Grains & Staples; Spices & Condiments; Grains & Staples',
   '0.00; 5.00; 0.00',
   '7; 15; 30', '6800.00; 1180.00; 1450.00'),

  -- September 2026 (SKU-RICE-25KG catalog price rises from 7200.00 to 7500.00)
  ('org_demo_stockroom', 18, 'ORD-2026-012', '2026-09-10', 'paid',
   'CUST-02', 'Al-Noor Superstore', 'buying@alnoorsuper.pk', 'Lahore',
   'SKU-RICE-25KG', 'Super Kernel Basmati 25kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '9', '7500.00'),
  ('org_demo_stockroom', 19, 'ORD-2026-012', '2026-09-10', 'paid',
   'CUST-02', 'Al-Noor Superstore', 'buying@alnoorsuper.pk', 'Lahore',
   'SKU-GHEE-5KG', 'Banaspati Ghee Tin 5kg', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '10', '2750.00'),

  -- October 2026 (`CUST-06` Peshawar Mart's ONLY order — Delete Anomaly example)
  ('org_demo_stockroom', 20, 'ORD-2026-013', '2026-10-05', 'paid',
   'CUST-06', 'Peshawar Mart', 'procurement@peshawarmart.pk', 'Peshawar',
   'SKU-TEA-900G', 'Danedar Black Tea Pouch 900g', 'CAT-BEV', 'Tea & Beverages', '18.00',
   '18', '1620.00'),
  ('org_demo_stockroom', 21, 'ORD-2026-014', '2026-10-24', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Lahore',
   'SKU-RICE-25KG', 'Super Kernel Basmati 25kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '15', '7500.00'),
  ('org_demo_stockroom', 22, 'ORD-2026-014', '2026-10-24', 'paid',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Lahore',
   'SKU-OIL-5L', 'Premium Cooking Oil 5L', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '10', '2800.00'),

  -- November 2026
  ('org_demo_stockroom', 23, 'ORD-2026-015', '2026-11-16', 'shipped',
   'CUST-05', 'Chenab Wholesale', 'sales@chenabwholesale.pk', 'Faisalabad',
   'SKU-GHEE-5KG', 'Banaspati Ghee Tin 5kg', 'CAT-OILS', 'Edible Oils & Ghee', '18.00',
   '14', '2750.00'),
  ('org_demo_stockroom', 24, 'ORD-2026-015', '2026-11-16', 'shipped',
   'CUST-05', 'Chenab Wholesale', 'sales@chenabwholesale.pk', 'Faisalabad',
   'SKU-ATTA-10KG', 'Chakki Whole Wheat Atta 10kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '22', '1450.00'),

  -- December 2026
  ('org_demo_stockroom', 25, 'ORD-2026-016', '2026-12-02', 'pending',
   'CUST-01', 'Tariq Traders', 'tariq@tariqtraders.pk', 'Lahore',
   'SKU-SUGAR-50KG', 'Refined Cane Sugar 50kg', 'CAT-GRAINS', 'Grains & Staples', '0.00',
   '6', '6800.00');
