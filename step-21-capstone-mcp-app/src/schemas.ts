import { z } from "zod";

export const code = z.string().trim().min(1).max(40).regex(/^[A-Z0-9][A-Z0-9_-]*$/);
export const quantity = z.number().int().min(1).max(100000);
export const status = z.enum(["submitted", "received", "cancelled"]);
export const orderLine = z.strictObject({ sku: code, quantity });
export const reorder = z.strictObject({
  warehouse: code,
  supplier: code,
  lines: z.array(orderLine).min(1).max(20).refine(
    (lines) => new Set(lines.map(({ sku }) => sku)).size === lines.length,
    "Each SKU may appear once.",
  ),
  notes: z.string().trim().max(500).optional(),
});
export const stockFilter = z.strictObject({
  sku: code.optional(),
  warehouse: code.optional(),
  lowOnly: z.boolean().optional(),
  offset: z.number().int().min(0).max(100000).optional(),
});
export const stockResult = z.object({
  rows: z.array(z.object({
    sku: code, product: z.string(), warehouse: code,
    onHand: z.number().int(), reorderPoint: z.number().int(),
  })),
  nextOffset: z.number().int().nullable(),
});
export const supplier = z.object({ code, name: z.string(), notes: z.string() });
export const supplierResult = z.object({ suppliers: z.array(supplier), nextOffset: z.number().int().nullable() });
const warehouse = z.object({ code, name: z.string() });
const catalogItem = z.object({ sku: code, product: z.string(), supplier: code, unitCents: z.number().int() });
export const reorderResult = z.object({
  suppliers: z.array(supplier.omit({ notes: true })),
  warehouses: z.array(warehouse),
  catalog: z.array(catalogItem),
  currency: z.literal("USD"),
  draft: reorder.nullable(),
});
export const order = z.object({
  id: z.uuid(), warehouse: code, supplier: code, status,
  notes: z.string(), createdAt: z.string(),
  lines: z.array(orderLine.extend({ unitCents: z.number().int() })),
});
export const orderResult = z.object({ order });
export const orderList = z.object({
  orders: z.array(order.omit({ lines: true, notes: true })),
  nextOffset: z.number().int().nullable(),
});
export const kpiResult = z.object({
  stockedItems: z.number().int(), lowStockItems: z.number().int(),
  unitsOnHand: z.number().int(), openOrders: z.number().int(),
  openOrderCents: z.number().int(), currency: z.literal("USD"),
});
