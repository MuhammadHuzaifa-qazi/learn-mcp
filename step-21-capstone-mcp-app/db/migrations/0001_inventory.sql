CREATE SCHEMA inventory;

CREATE TABLE inventory.settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL CHECK (currency = 'USD')
);
CREATE TABLE inventory.products (
  org_id text NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, sku)
);
CREATE TABLE inventory.warehouses (
  org_id text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, code)
);
CREATE TABLE inventory.suppliers (
  org_id text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  notes text NOT NULL DEFAULT '',
  PRIMARY KEY (org_id, code)
);
CREATE TABLE inventory.supplier_catalog (
  org_id text NOT NULL,
  supplier_code text NOT NULL,
  sku text NOT NULL,
  unit_cents integer NOT NULL CHECK (unit_cents >= 0),
  PRIMARY KEY (org_id, supplier_code, sku),
  FOREIGN KEY (org_id, supplier_code) REFERENCES inventory.suppliers,
  FOREIGN KEY (org_id, sku) REFERENCES inventory.products
);
CREATE TABLE inventory.stock (
  org_id text NOT NULL,
  warehouse_code text NOT NULL,
  sku text NOT NULL,
  reorder_point integer NOT NULL CHECK (reorder_point >= 0),
  PRIMARY KEY (org_id, warehouse_code, sku),
  FOREIGN KEY (org_id, warehouse_code) REFERENCES inventory.warehouses,
  FOREIGN KEY (org_id, sku) REFERENCES inventory.products
);
CREATE TABLE inventory.purchase_orders (
  org_id text NOT NULL,
  id uuid NOT NULL,
  warehouse_code text NOT NULL,
  supplier_code text NOT NULL,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'received', 'cancelled')),
  notes text NOT NULL DEFAULT '',
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, warehouse_code) REFERENCES inventory.warehouses,
  FOREIGN KEY (org_id, supplier_code) REFERENCES inventory.suppliers
);
CREATE TABLE inventory.purchase_order_lines (
  org_id text NOT NULL,
  order_id uuid NOT NULL,
  sku text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_cents integer NOT NULL CHECK (unit_cents >= 0),
  PRIMARY KEY (org_id, order_id, sku),
  FOREIGN KEY (org_id, order_id) REFERENCES inventory.purchase_orders,
  FOREIGN KEY (org_id, sku) REFERENCES inventory.products
);
CREATE TABLE inventory.stock_movements (
  org_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  warehouse_code text NOT NULL,
  sku text NOT NULL,
  quantity_delta integer NOT NULL CHECK (quantity_delta <> 0),
  order_id uuid,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_id, sku),
  FOREIGN KEY (org_id, warehouse_code, sku) REFERENCES inventory.stock,
  FOREIGN KEY (org_id, order_id, sku) REFERENCES inventory.purchase_order_lines
);
CREATE INDEX ON inventory.stock_movements (org_id, warehouse_code, sku);
CREATE INDEX ON inventory.purchase_orders (org_id, created_at DESC, id);
CREATE TABLE inventory.confirmations (
  org_id text NOT NULL,
  nonce uuid NOT NULL,
  PRIMARY KEY (org_id, nonce)
);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['settings', 'products', 'warehouses', 'suppliers',
    'supplier_catalog', 'stock', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'confirmations']
  LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE inventory.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant ON inventory.%I USING (org_id = current_setting(''app.org_id'', true)) WITH CHECK (org_id = current_setting(''app.org_id'', true))',
      table_name
    );
  END LOOP;
END $$;

REVOKE ALL ON SCHEMA inventory FROM PUBLIC;
GRANT USAGE ON SCHEMA inventory TO inventory_app;
GRANT SELECT ON ALL TABLES IN SCHEMA inventory TO inventory_app;
GRANT INSERT ON inventory.purchase_orders, inventory.purchase_order_lines, inventory.stock_movements, inventory.confirmations TO inventory_app;
GRANT UPDATE (status) ON inventory.purchase_orders TO inventory_app;
