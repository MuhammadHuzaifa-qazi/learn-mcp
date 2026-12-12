import type pg from "pg";

export async function seedCompany(db: pg.Client, orgId: string, units: number) {
  // Set the same transaction-scoped identity the Worker uses, including for forced RLS.
  await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
  const { rowCount } = await db.query(
    "INSERT INTO inventory.settings VALUES ($1, 'USD') ON CONFLICT DO NOTHING", [orgId],
  );
  if (!rowCount) return;
  await db.query("INSERT INTO inventory.products VALUES ($1, 'SKU-001', 'Packing tape'), ($1, 'SKU-002', 'Thermal labels')", [orgId]);
  await db.query("INSERT INTO inventory.warehouses VALUES ($1, 'MAIN', 'Main warehouse')", [orgId]);
  await db.query("INSERT INTO inventory.suppliers VALUES ($1, 'SUP-01', 'North Supply', 'Orders close on Fridays. Standard lead time is five days.')", [orgId]);
  await db.query("INSERT INTO inventory.supplier_catalog VALUES ($1, 'SUP-01', 'SKU-001', 250), ($1, 'SUP-01', 'SKU-002', 480)", [orgId]);
  await db.query("INSERT INTO inventory.stock VALUES ($1, 'MAIN', 'SKU-001', 10), ($1, 'MAIN', 'SKU-002', 12)", [orgId]);
  await db.query(`INSERT INTO inventory.stock_movements (org_id, warehouse_code, sku, quantity_delta)
    VALUES ($1, 'MAIN', 'SKU-001', $2), ($1, 'MAIN', 'SKU-002', 30)`, [orgId, units]);
}
