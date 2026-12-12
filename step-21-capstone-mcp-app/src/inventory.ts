import pg from "pg";
import { z } from "zod";
import { Socket } from "node:net";
import type { TenantContext } from "./tenant.ts";
import { hashArguments, markUntrustedText } from "./security.ts";

import { stockFilter, stockResult, supplier, reorder, reorderResult, order, orderResult, status, orderList, kpiResult } from "./schemas.ts";

export class InventoryError extends Error {}

export async function withInventory<T>(
  connectionString: string,
  tenant: Pick<TenantContext, "orgId">,
  task: (client: pg.Client) => Promise<T>,
): Promise<T> {
  // The Node-compatible socket keeps pg's stream shutdown on the same path in
  // Workers and in Node, including local Hyperdrive connections.
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    stream: () => new Socket(),
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [tenant.orgId]);
    const result = await task(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

function page<T>(rows: T[], offset = 0) {
  return { rows: rows.slice(0, 25), nextOffset: rows.length > 25 ? offset + 25 : null };
}

export async function getStock(db: pg.Client, filters: z.infer<typeof stockFilter>) {
  const { rows } = await db.query(
    `SELECT s.sku, p.name product, s.warehouse_code warehouse, s.reorder_point "reorderPoint",
       COALESCE(sum(m.quantity_delta), 0)::integer "onHand"
     FROM inventory.stock s JOIN inventory.products p USING (org_id, sku)
     LEFT JOIN inventory.stock_movements m USING (org_id, warehouse_code, sku)
     WHERE ($1::text IS NULL OR s.sku = $1) AND ($2::text IS NULL OR s.warehouse_code = $2)
     GROUP BY s.org_id, s.warehouse_code, s.sku, p.name, s.reorder_point
     HAVING (NOT $3::boolean OR COALESCE(sum(m.quantity_delta), 0) <= s.reorder_point)
     ORDER BY s.sku, s.warehouse_code LIMIT 26 OFFSET $4`,
    [filters.sku ?? null, filters.warehouse ?? null, filters.lowOnly ?? false, filters.offset ?? 0],
  );
  return stockResult.parse(page(rows, filters.offset));
}

export async function getSuppliers(db: pg.Client, sku?: string, offset = 0) {
  const { rows } = await db.query<z.infer<typeof supplier>>(
    `SELECT s.code, s.name, s.notes FROM inventory.suppliers s
     WHERE $1::text IS NULL OR EXISTS (
       SELECT 1 FROM inventory.supplier_catalog c
       WHERE (c.org_id, c.supplier_code) = (s.org_id, s.code) AND c.sku = $1
     ) ORDER BY s.code LIMIT 26 OFFSET $2`, [sku ?? null, offset],
  );
  const result = page(rows.map((row) => ({ ...row, notes: row.notes ? markUntrustedText(row.notes) : "" })), offset);
  return { suppliers: result.rows, nextOffset: result.nextOffset };
}

export async function getReorderOptions(db: pg.Client, draft: z.infer<typeof reorder> | null, sku?: string) {
  const suppliers = await db.query("SELECT code, name FROM inventory.suppliers ORDER BY code LIMIT 100");
  const warehouses = await db.query("SELECT code, name FROM inventory.warehouses ORDER BY code LIMIT 50");
  const catalog = await db.query(
    `SELECT c.sku, p.name product, c.supplier_code supplier, c.unit_cents "unitCents"
     FROM inventory.supplier_catalog c JOIN inventory.products p USING (org_id, sku)
     WHERE $1::text[] IS NULL OR c.sku = ANY($1)
     ORDER BY c.sku, c.supplier_code LIMIT 100`,
    [sku ? [...new Set([sku, ...(draft?.lines.map((line) => line.sku) ?? [])])] : null],
  );
  return reorderResult.parse({
    suppliers: suppliers.rows, warehouses: warehouses.rows, catalog: catalog.rows,
    draft, currency: await currency(db),
  });
}

async function currency(db: pg.Client): Promise<"USD"> {
  const { rows } = await db.query<{ currency: "USD" }>("SELECT currency FROM inventory.settings");
  return rows[0]?.currency ?? "USD";
}

const orderFields = 'id, warehouse_code warehouse, supplier_code supplier, status, created_at::text "createdAt"';

export async function getOrder(db: pg.Client, id: string) {
  const { rows: [header] } = await db.query<z.infer<typeof order> >(
    `SELECT ${orderFields}, notes FROM inventory.purchase_orders WHERE id = $1`, [id],
  );
  if (!header) throw new InventoryError("Purchase order not found. List your company's orders and choose an ID.");
  const lines = await db.query(
    `SELECT sku, quantity, unit_cents "unitCents" FROM inventory.purchase_order_lines
     WHERE order_id = $1 ORDER BY sku`, [id],
  );
  return orderResult.parse({ order: { ...header, notes: header.notes ? markUntrustedText(header.notes) : "", lines: lines.rows } });
}

export async function listOrders(db: pg.Client, filter?: z.infer<typeof status>, offset = 0) {
  const { rows } = await db.query(
    `SELECT ${orderFields} FROM inventory.purchase_orders WHERE $1::text IS NULL OR status = $1
     ORDER BY created_at DESC, id LIMIT 26 OFFSET $2`, [filter ?? null, offset],
  );
  const result = page(rows, offset);
  return orderList.parse({ orders: result.rows, nextOffset: result.nextOffset });
}

export async function placeOrder(db: pg.Client, orgId: string, id: string, draft: z.infer<typeof reorder>) {
  const requestHash = await hashArguments({
    ...draft, notes: draft.notes ?? "",
    lines: [...draft.lines].sort((a, b) => a.sku.localeCompare(b.sku)),
  });
  const { rowCount } = await db.query(
    `INSERT INTO inventory.purchase_orders (org_id, id, warehouse_code, supplier_code, notes, request_hash)
     SELECT $1, $2, w.code, s.code, $5, $6 FROM inventory.warehouses w CROSS JOIN inventory.suppliers s
     WHERE w.code = $3 AND s.code = $4 ON CONFLICT (org_id, id) DO NOTHING`,
    [orgId, id, draft.warehouse, draft.supplier, draft.notes ?? "", requestHash],
  );
  if (rowCount === 0) {
    const { rows: [existing] } = await db.query<{ request_hash: string }>(
      "SELECT request_hash FROM inventory.purchase_orders WHERE id = $1", [id],
    );
    if (!existing) throw new InventoryError("Warehouse or supplier not found. Refresh the reorder form.");
    if (requestHash !== existing.request_hash) {
      throw new InventoryError("This submission ID belongs to a different order. Open a new reorder form.");
    }
    return getOrder(db, id);
  }
  const { rowCount: count } = await db.query(
    `INSERT INTO inventory.purchase_order_lines (org_id, order_id, sku, quantity, unit_cents)
     SELECT $1, $2, l.sku, l.quantity, c.unit_cents
     FROM jsonb_to_recordset($5::jsonb) AS l(sku text, quantity integer)
     JOIN inventory.supplier_catalog c ON c.sku = l.sku AND c.supplier_code = $3
     JOIN inventory.stock s ON (s.org_id, s.sku) = (c.org_id, c.sku) AND s.warehouse_code = $4`,
    [orgId, id, draft.supplier, draft.warehouse, JSON.stringify(draft.lines)],
  );
  if (count !== draft.lines.length) {
    throw new InventoryError("A line is unavailable from that supplier or warehouse. Refresh the reorder form.");
  }
  return getOrder(db, id);
}

export async function changeOrder(db: pg.Client, orgId: string, id: string, next: "received" | "cancelled", nonce?: string) {
  if (nonce) {
    const { rowCount } = await db.query(
      "INSERT INTO inventory.confirmations VALUES ($1, $2) ON CONFLICT DO NOTHING", [orgId, nonce],
    );
    if (rowCount === 0) throw new InventoryError("Confirmation was already used. Check the current purchase order.");
  }
  const updated = await db.query<{ warehouse: string }>(
    `UPDATE inventory.purchase_orders SET status = $2
     WHERE id = $1 AND status = 'submitted' RETURNING warehouse_code warehouse`, [id, next],
  );
  if (updated.rows[0] && next === "received") {
    await db.query(
      `INSERT INTO inventory.stock_movements (org_id, warehouse_code, sku, quantity_delta, order_id)
       SELECT org_id, $2, sku, quantity, order_id FROM inventory.purchase_order_lines WHERE order_id = $1`,
      [id, updated.rows[0].warehouse],
    );
  }
  const result = await getOrder(db, id);
  if (result.order.status !== next) throw new InventoryError(`This order is already ${result.order.status}.`);
  return result;
}

export async function getKpis(db: pg.Client) {
  const { rows } = await db.query(
    `WITH levels AS (
       SELECT s.sku, s.reorder_point, COALESCE(sum(m.quantity_delta), 0) AS on_hand
       FROM inventory.stock s LEFT JOIN inventory.stock_movements m USING (org_id, warehouse_code, sku)
       GROUP BY s.org_id, s.warehouse_code, s.sku, s.reorder_point
     )
     SELECT count(*)::integer "stockedItems",
       count(*) FILTER (WHERE on_hand <= reorder_point)::integer "lowStockItems",
       COALESCE(sum(on_hand), 0)::float8 "unitsOnHand",
       (SELECT count(*)::integer FROM inventory.purchase_orders WHERE status = 'submitted') "openOrders",
       (SELECT COALESCE(sum(l.quantity::bigint * l.unit_cents), 0)::float8
        FROM inventory.purchase_order_lines l JOIN inventory.purchase_orders p
        ON (p.org_id, p.id) = (l.org_id, l.order_id) WHERE p.status = 'submitted') "openOrderCents"
     FROM levels`,
  );
  return kpiResult.parse({ ...rows[0], currency: await currency(db) });
}
