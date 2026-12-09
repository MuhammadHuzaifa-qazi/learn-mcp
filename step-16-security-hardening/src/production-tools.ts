import type { Client } from "pg";
import { appendEvent, type PendingEvent } from "./events";

export const SUMMARY_DIMENSIONS = ["month", "product", "customer"] as const;
export type SummaryDimension = (typeof SUMMARY_DIMENSIONS)[number];

export const ORDER_STATUSES = [
  "pending",
  "paid",
  "shipped",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATABLE_ORDER_STATUSES = ["pending", "paid", "shipped"] as const;
export type CreatableOrderStatus = (typeof CREATABLE_ORDER_STATUSES)[number];

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

export interface OrderLineSummary {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderPageItem {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineSummary[];
}

export interface ListOrdersOptions {
  dateFrom?: string;
  dateTo?: string;
  customer?: string;
  product?: string;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
}

export interface ListOrdersResult {
  organizationId: string;
  appliedFilters: {
    dateFrom: string | null;
    dateTo: string | null;
    customer: string | null;
    product: string | null;
    status: OrderStatus | null;
    limit: number;
  };
  returnedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderPageItem[];
  summaryText: string;
}

export interface GetSalesSummaryOptions {
  groupBy: SummaryDimension;
  year?: number;
  dateFrom?: string;
  dateTo?: string;
  limit: number;
}

export interface GetSalesSummaryResult {
  organizationId: string;
  groupBy: SummaryDimension;
  appliedFilters: {
    year: number | null;
    dateFrom: string | null;
    dateTo: string | null;
    limit: number;
  };
  totals: {
    orderCount: number;
    unitsSold: number;
    totalRevenue: number;
  };
  rowCount: number;
  rows: Record<string, unknown>[];
  summaryText: string;
}

export interface CreateOrderLineInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  status?: CreatableOrderStatus;
  orderId?: string;
  items: CreateOrderLineInput[];
}

export interface CreatedOrderResult {
  organizationId: string;
  createdByUserId: string;
  orderId: string;
  orderDate: string;
  status: CreatableOrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineSummary[];
  emittedEvents: PendingEvent[];
  summaryText: string;
}

interface OrderCursorPayload {
  d: string;
  i: string;
}

function roundMoney(value: unknown): number {
  const num = Number(value ?? 0);
  return Math.round(num * 100) / 100;
}

/**
 * Validates that an ISO `YYYY-MM-DD` string is a real calendar date (rejecting
 * impossible dates such as `2026-02-30` before reaching SQL).
 */
export function assertValidIsoDate(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new ToolValidationError(
      `Invalid ${fieldName} "${raw}". Expected an ISO calendar date in YYYY-MM-DD format (for example "2026-11-15").`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() + 1 !== month ||
    utc.getUTCDate() !== day
  ) {
    throw new ToolValidationError(
      `Invalid calendar date for ${fieldName}: "${trimmed}" does not exist. Provide a real YYYY-MM-DD date and retry.`,
    );
  }
  return trimmed;
}

export function encodeOrderCursor(orderDate: string, orderId: string): string {
  const json = JSON.stringify({ d: orderDate, i: orderId } satisfies OrderCursorPayload);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let idx = 0; idx < bytes.length; idx += 1) {
    binary += String.fromCharCode(bytes[idx]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeOrderCursor(cursor: string): {
  orderDate: string;
  orderId: string;
} {
  const trimmed = cursor.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new ToolValidationError(
      "Invalid pagination cursor. Omit `cursor` to start from the first page of orders.",
    );
  }
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded =
      normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let idx = 0; idx < binary.length; idx += 1) {
      bytes[idx] = binary.charCodeAt(idx);
    }
    const parsed = JSON.parse(
      new TextDecoder().decode(bytes),
    ) as Partial<OrderCursorPayload>;
    if (
      typeof parsed.d !== "string" ||
      typeof parsed.i !== "string" ||
      !parsed.i.trim()
    ) {
      throw new Error("Malformed cursor payload");
    }
    const validDate = assertValidIsoDate(parsed.d, "cursor.orderDate");
    return { orderDate: validDate, orderId: parsed.i.trim() };
  } catch {
    throw new ToolValidationError(
      "Invalid pagination cursor. Pass the exact `nextCursor` returned by a previous `list_orders` call, or omit `cursor` to fetch the first page.",
    );
  }
}

function generateOrderId(orderDate: string): string {
  const compactDate = orderDate.replace(/-/g, "");
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  const hex = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `ORD-${compactDate}-${hex}`;
}

/**
 * Lists orders for `orgId` with optional date-range, customer, product, and status
 * filters plus deterministic keyset (`(order_date DESC, order_id DESC)`) cursor
 * pagination so tool responses always stay small inside the AI model's context window.
 *
 * Must be executed inside `forTenant(ctx, fn)` so PostgreSQL Row-Level Security
 * enforces `org_id = current_setting('app.tenant_id', true)` alongside the explicit
 * `WHERE o.org_id = $1` defense-in-depth predicates.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  options: ListOrdersOptions,
): Promise<ListOrdersResult> {
  const dateFrom = options.dateFrom
    ? assertValidIsoDate(options.dateFrom, "dateFrom")
    : null;
  const dateTo = options.dateTo
    ? assertValidIsoDate(options.dateTo, "dateTo")
    : null;

  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new ToolValidationError(
      `Invalid date range: dateFrom ("${dateFrom}") cannot be after dateTo ("${dateTo}"). Swap the dates and retry.`,
    );
  }

  const customerFilter = options.customer?.trim() || null;
  const productFilter = options.product?.trim() || null;
  const statusFilter = options.status ?? null;
  const decodedCursor = options.cursor
    ? decodeOrderCursor(options.cursor)
    : null;

  const pageSize = options.limit;
  const fetchLimit = pageSize + 1;

  const headerRes = await client.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    city: string;
    line_count: number;
    total_units: number;
    order_total: string;
  }>(
    `SELECT
       o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.status,
       o.customer_id,
       c.name AS customer_name,
       c.city,
       count(oi.product_id)::int AS line_count,
       COALESCE(sum(oi.quantity), 0)::int AS total_units,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS order_total
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR o.status = $4::text)
       AND (
         $5::text IS NULL
         OR lower(c.customer_id) = lower($5::text)
         OR c.name ILIKE ('%' || $5::text || '%')
         OR c.email ILIKE ('%' || $5::text || '%')
       )
       AND (
         $6::text IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.order_items oi_filter
           JOIN public.products p_filter
             ON p_filter.org_id = oi_filter.org_id
            AND p_filter.product_id = oi_filter.product_id
           WHERE oi_filter.org_id = $1
             AND oi_filter.order_id = o.order_id
             AND (
               lower(p_filter.product_id) = lower($6::text)
               OR lower(p_filter.sku) = lower($6::text)
               OR p_filter.name ILIKE ('%' || $6::text || '%')
             )
         )
       )
       AND (
         $7::date IS NULL
         OR (o.order_date, o.order_id) < ($7::date, $8::text)
       )
     GROUP BY o.order_id, o.order_date, o.status, o.customer_id, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $9`,
    [
      orgId,
      dateFrom,
      dateTo,
      statusFilter,
      customerFilter,
      productFilter,
      decodedCursor?.orderDate ?? null,
      decodedCursor?.orderId ?? null,
      fetchLimit,
    ],
  );

  const hasMore = headerRes.rows.length > pageSize;
  const pageRows = hasMore ? headerRes.rows.slice(0, pageSize) : headerRes.rows;
  const orderIds = pageRows.map((r) => r.order_id);

  const itemsByOrder = new Map<string, OrderLineSummary[]>();
  if (orderIds.length > 0) {
    const itemsRes = await client.query<{
      order_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: number;
      unit_price: string;
      line_total: string;
    }>(
      `SELECT
         oi.order_id,
         oi.product_id,
         p.sku,
         p.name AS product_name,
         oi.quantity,
         oi.unit_price,
         (oi.quantity * oi.unit_price)::numeric(12,2) AS line_total
       FROM public.order_items oi
       JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
         AND oi.order_id = ANY($2::text[])
       ORDER BY oi.order_id DESC, p.sku ASC`,
      [orgId, orderIds],
    );

    for (const item of itemsRes.rows) {
      const list = itemsByOrder.get(item.order_id) ?? [];
      list.push({
        productId: item.product_id,
        sku: item.sku,
        productName: item.product_name,
        quantity: item.quantity,
        unitPrice: roundMoney(item.unit_price),
        lineTotal: roundMoney(item.line_total),
      });
      itemsByOrder.set(item.order_id, list);
    }
  }

  const orders: OrderPageItem[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    status: row.status,
    customerId: row.customer_id,
    customerName: row.customer_name,
    city: row.city,
    lineCount: row.line_count,
    totalUnits: row.total_units,
    orderTotal: roundMoney(row.order_total),
    items: itemsByOrder.get(row.order_id) ?? [],
  }));

  const lastRow = orders[orders.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeOrderCursor(lastRow.orderDate, lastRow.orderId)
      : null;

  const summaryLines =
    orders.length === 0
      ? [
          decodedCursor
            ? "No additional orders match the requested filters after this cursor."
            : "No orders matched the requested filters for your company.",
        ]
      : [
          `Showing ${orders.length} order${orders.length === 1 ? "" : "s"}${hasMore ? ` (more available — pass nextCursor="${nextCursor}" to fetch the next page)` : " (end of results)"}:`,
          ...orders.map(
            (o) =>
              `- ${o.orderId} (${o.orderDate}, ${o.status}) — ${o.customerName} [${o.customerId}, ${o.city}]: PKR ${o.orderTotal.toFixed(2)} (${o.lineCount} item${o.lineCount === 1 ? "" : "s"}, ${o.totalUnits} units)`,
          ),
        ];

  return {
    organizationId: orgId,
    appliedFilters: {
      dateFrom,
      dateTo,
      customer: customerFilter,
      product: productFilter,
      status: statusFilter,
      limit: pageSize,
    },
    returnedCount: orders.length,
    hasMore,
    nextCursor,
    orders,
    summaryText: summaryLines.join("\n"),
  };
}

/**
 * Creates a validated Stockroom order and all of its `order_items` atomically inside
 * the caller's `forTenant` transaction, copying each product's current `catalog_price`
 * into `order_items.unit_price` (Step 05 purposeful copy).
 *
 * Security & Lesson 19.10 guarantees:
 * - Never accepts `org_id` or `unit_price` from tool input.
 * - Returns the **exact same** "not found" message whether a customer/product ID
 *   does not exist at all or belongs to another company, leaking zero cross-tenant
 *   existence information.
 */
export async function createOrder(
  client: Client,
  orgId: string,
  createdByUserId: string,
  input: CreateOrderInput,
  requestId: string = crypto.randomUUID(),
): Promise<CreatedOrderResult> {
  const customerId = input.customerId.trim();
  const orderDate = input.orderDate
    ? assertValidIsoDate(input.orderDate, "orderDate")
    : new Date().toISOString().slice(0, 10);
  const status: CreatableOrderStatus = input.status ?? "pending";

  const seenProductKeys = new Set<string>();
  for (const line of input.items) {
    const normalizedKey = line.productId.trim().toUpperCase();
    if (seenProductKeys.has(normalizedKey)) {
      throw new ToolValidationError(
        `Duplicate product "${line.productId}" in order items. Combine quantities into a single line per product and retry.`,
      );
    }
    seenProductKeys.add(normalizedKey);
  }

  // 1. Verify customer belongs to `orgId`. Identical error for missing vs other-tenant IDs (Lesson 19.10).
  const customerRes = await client.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
       AND customer_id = $2
     LIMIT 1`,
    [orgId, customerId],
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    throw new ToolValidationError(
      `Customer "${customerId}" was not found. Use get_sales_summary (groupBy="customer") or answer_business_question (question="customers_without_orders") to view valid customer IDs, then retry.`,
    );
  }

  // 2. Look up all requested products in `orgId` and copy current `catalog_price`.
  //    Identical "not found" error whether the product does not exist or belongs to another company.
  const requestedIds = input.items.map((i) => i.productId.trim());
  const productsRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: string;
    active: boolean;
  }>(
    `SELECT product_id, sku, name, catalog_price, active
     FROM public.products
     WHERE org_id = $1
       AND (product_id = ANY($2::text[]) OR sku = ANY($2::text[]))`,
    [orgId, requestedIds],
  );

  const productLookup = new Map<
    string,
    {
      productId: string;
      sku: string;
      name: string;
      catalogPrice: number;
      active: boolean;
    }
  >();
  for (const p of productsRes.rows) {
    const entry = {
      productId: p.product_id,
      sku: p.sku,
      name: p.name,
      catalogPrice: roundMoney(p.catalog_price),
      active: p.active,
    };
    productLookup.set(p.product_id.toUpperCase(), entry);
    productLookup.set(p.sku.toUpperCase(), entry);
  }

  const resolvedLines: OrderLineSummary[] = [];
  const canonicalProductIds = new Set<string>();
  for (const item of input.items) {
    const match = productLookup.get(item.productId.trim().toUpperCase());
    if (!match) {
      throw new ToolValidationError(
        `Product "${item.productId}" was not found. Use get_sales_summary (groupBy="product") or answer_business_question (question="unsold_products") to view valid product SKUs, then retry.`,
      );
    }
    if (!match.active) {
      throw new ToolValidationError(
        `Product "${match.sku}" (${match.name}) is currently inactive and cannot be added to new orders. Choose an active catalog product and retry.`,
      );
    }
    if (canonicalProductIds.has(match.productId)) {
      throw new ToolValidationError(
        `Product "${match.sku}" was specified more than once in items. Combine quantities into one line item and retry.`,
      );
    }
    canonicalProductIds.add(match.productId);

    const lineTotal = roundMoney(item.quantity * match.catalogPrice);
    resolvedLines.push({
      productId: match.productId,
      sku: match.sku,
      productName: match.name,
      quantity: item.quantity,
      unitPrice: match.catalogPrice,
      lineTotal,
    });
  }

  // 3. Determine `order_id` and ensure it does not collide within `orgId`.
  const orderId = input.orderId?.trim() || generateOrderId(orderDate);
  const existingOrderRes = await client.query<{ order_id: string }>(
    `SELECT order_id
     FROM public.orders
     WHERE org_id = $1
       AND order_id = $2
     LIMIT 1`,
    [orgId, orderId],
  );
  if (existingOrderRes.rows.length > 0) {
    throw new ToolValidationError(
      `Order "${orderId}" already exists for your company. Omit orderId to generate a fresh ID or supply a new orderId.`,
    );
  }

  // Capture the crossing point inside the same transaction as the order. The
  // threshold event is emitted only on the first crossing in a calendar month.
  const monthStart = `${orderDate.slice(0, 7)}-01`;
  const previousRevenueRes = await client.query<{ total: string; threshold: string }>(
    `SELECT
       COALESCE((SELECT sum(oi.quantity * oi.unit_price)
                 FROM public.orders o
                 JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                 WHERE o.org_id = $1
                   AND o.order_date >= $2::date
                   AND o.order_date < ($2::date + interval '1 month')
                   AND o.status IN ('paid', 'shipped')), 0)::numeric AS total,
       COALESCE((SELECT sales_threshold FROM public.company_settings WHERE org_id = $1 LIMIT 1), 100000.00)::numeric AS threshold`,
    [orgId, monthStart],
  );
  const previousRevenue = Number(previousRevenueRes.rows[0]?.total ?? 0);
  const threshold = Number(previousRevenueRes.rows[0]?.threshold ?? 100_000);

  // 4. Insert `orders` header and all `order_items` lines inside the same transaction.
  await client.query(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [orgId, orderId, customer.customer_id, orderDate, status],
  );

  for (const line of resolvedLines) {
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, orderId, line.productId, line.quantity, line.unitPrice],
    );
  }

  const totalUnits = resolvedLines.reduce((acc, l) => acc + l.quantity, 0);
  const orderTotal = roundMoney(
    resolvedLines.reduce((acc, l) => acc + l.lineTotal, 0),
  );

  const emittedEvents: PendingEvent[] = [];
  emittedEvents.push(
    await appendEvent(client, {
      orgId,
      eventName: "order.created",
      payload: {
        orderId,
        total: orderTotal,
        customerName: customer.name,
        orgId,
        userId: createdByUserId,
        requestId,
      },
    }),
  );

  const currentRevenue = previousRevenue + (status === "paid" || status === "shipped" ? orderTotal : 0);
  if (previousRevenue < threshold && currentRevenue >= threshold) {
    emittedEvents.push(
      await appendEvent(client, {
        orgId,
        eventName: "sales.threshold_reached",
        payload: {
          month: monthStart.slice(0, 7),
          total: currentRevenue,
          threshold,
          orgId,
          userId: createdByUserId,
          requestId,
        },
      }),
    );
  }

  const summaryText =
    `Created order ${orderId} (${orderDate}, status: ${status}) for ${customer.name} [${customer.customer_id}, ${customer.city}] — ` +
    `PKR ${orderTotal.toFixed(2)} across ${resolvedLines.length} item${resolvedLines.length === 1 ? "" : "s"} (${totalUnits} units):\n` +
    resolvedLines
      .map(
        (l) =>
          `- ${l.productName} [${l.sku}]: ${l.quantity} × PKR ${l.unitPrice.toFixed(2)} = PKR ${l.lineTotal.toFixed(2)}`,
      )
      .join("\n");

  return {
    organizationId: orgId,
    createdByUserId,
    orderId,
    orderDate,
    status,
    customerId: customer.customer_id,
    customerName: customer.name,
    city: customer.city,
    lineCount: resolvedLines.length,
    totalUnits,
    orderTotal,
    items: resolvedLines,
    emittedEvents,
    summaryText,
  };
}

export interface OrderDetailResult extends OrderPageItem {
  organizationId: string;
  summaryText: string;
}

export interface OrderFormCustomerOption {
  customerId: string;
  name: string;
  city: string;
  email: string;
}

export interface OrderFormProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

export interface LoadOrderFormOptions {
  defaultCustomerId?: string;
  defaultStatus?: CreatableOrderStatus;
  defaultOrderDate?: string;
  customerLimit?: number;
  productLimit?: number;
}

export interface OrderFormBootstrapResult {
  organizationId: string;
  organizationName: string;
  currency: string;
  defaultCustomerId: string | null;
  defaultStatus: CreatableOrderStatus;
  defaultOrderDate: string;
  customers: OrderFormCustomerOption[];
  products: OrderFormProductOption[];
  summaryText: string;
}

/**
 * Loads the signed-in company's customers and active catalog products strictly
 * within `orgId` (`WHERE org_id = $1` + PostgreSQL RLS) to populate the interactive
 * `OrderForm` MCP Apps widget, alongside a complete text summary for non-UI clients.
 */
export async function loadOrderFormBootstrap(
  client: Client,
  orgId: string,
  orgName: string,
  currency: string,
  options: LoadOrderFormOptions = {},
): Promise<OrderFormBootstrapResult> {
  const defaultOrderDate = options.defaultOrderDate
    ? assertValidIsoDate(options.defaultOrderDate, "defaultOrderDate")
    : new Date().toISOString().slice(0, 10);
  const defaultStatus: CreatableOrderStatus = options.defaultStatus ?? "pending";
  const customerLimit = Math.min(Math.max(options.customerLimit ?? 50, 1), 100);
  const productLimit = Math.min(Math.max(options.productLimit ?? 50, 1), 100);

  const customersRes = await client.query<{
    customer_id: string;
    name: string;
    city: string;
    email: string;
  }>(
    `SELECT
       c.customer_id,
       c.name,
       c.city,
       c.email
     FROM public.customers c
     WHERE c.org_id = $1
     ORDER BY c.name ASC, c.customer_id ASC
     LIMIT $2`,
    [orgId, customerLimit],
  );

  const productsRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    catalog_price: string;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       cat.name AS category_name,
       p.catalog_price
     FROM public.products p
     JOIN public.categories cat
       ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     WHERE p.org_id = $1
       AND p.active = true
     ORDER BY p.name ASC, p.sku ASC
     LIMIT $2`,
    [orgId, productLimit],
  );

  const customers: OrderFormCustomerOption[] = customersRes.rows.map((row) => ({
    customerId: row.customer_id,
    name: row.name,
    city: row.city,
    email: row.email,
  }));

  const products: OrderFormProductOption[] = productsRes.rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    categoryName: row.category_name,
    catalogPrice: roundMoney(row.catalog_price),
  }));

  const requestedCustomer = options.defaultCustomerId?.trim() || null;
  const matchedDefaultCustomer = requestedCustomer
    ? (customers.find(
        (c) => c.customerId.toLowerCase() === requestedCustomer.toLowerCase(),
      )?.customerId ?? null)
    : (customers[0]?.customerId ?? null);

  const summaryLines = [
    `Opened interactive Stockroom order-entry form for "${orgName}" (${customers.length} customer${customers.length === 1 ? "" : "s"}, ${products.length} active catalog product${products.length === 1 ? "" : "s"}, currency ${currency}).`,
    customers.length > 0
      ? `Customers: ${customers.map((c) => `${c.name} [${c.customerId}, ${c.city}]`).join("; ")}`
      : "Customers: none registered yet.",
    products.length > 0
      ? `Active products: ${products.map((p) => `${p.name} [${p.sku}: ${currency} ${p.catalogPrice.toFixed(2)}]`).join("; ")}`
      : "Active products: none available.",
    "Submit inside the form widget (which calls create_order through the host), or reply in chat with a customer ID and product quantities to call create_order directly.",
  ];

  return {
    organizationId: orgId,
    organizationName: orgName,
    currency,
    defaultCustomerId: matchedDefaultCustomer,
    defaultStatus,
    defaultOrderDate,
    customers,
    products,
    summaryText: summaryLines.join("\n"),
  };
}

/**
 * Fetches a single order and its line items strictly within `orgId` (`WHERE o.org_id = $1 AND o.order_id = $2`).
 *
 * Returns the **exact same** `"not found"` message whether `orderId` does not exist
 * or belongs to another tenant (Book Lesson 19.10 — zero cross-tenant existence oracle).
 */
export async function getOrderById(
  client: Client,
  orgId: string,
  rawOrderId: string,
): Promise<OrderDetailResult> {
  const orderId = rawOrderId.trim();
  if (!orderId) {
    throw new ToolValidationError("orderId must be a non-empty string.");
  }

  const headerRes = await client.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    city: string;
    line_count: number;
    total_units: number;
    order_total: string;
  }>(
    `SELECT
       o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.status,
       o.customer_id,
       c.name AS customer_name,
       c.city,
       count(oi.product_id)::int AS line_count,
       COALESCE(sum(oi.quantity), 0)::int AS total_units,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS order_total
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.order_id = $2
     GROUP BY o.order_id, o.order_date, o.status, o.customer_id, c.name, c.city
     LIMIT 1`,
    [orgId, orderId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    throw new ToolValidationError(
      `Order "${orderId}" was not found for your company. Use list_orders to view valid order IDs belonging to your company.`,
    );
  }

  const itemsRes = await client.query<{
    product_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_price: string;
    line_total: string;
  }>(
    `SELECT
       oi.product_id,
       p.sku,
       p.name AS product_name,
       oi.quantity,
       oi.unit_price,
       (oi.quantity * oi.unit_price)::numeric(12,2) AS line_total
     FROM public.order_items oi
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1
       AND oi.order_id = $2
     ORDER BY p.sku ASC`,
    [orgId, orderId],
  );

  const items: OrderLineSummary[] = itemsRes.rows.map((item) => ({
    productId: item.product_id,
    sku: item.sku,
    productName: item.product_name,
    quantity: item.quantity,
    unitPrice: roundMoney(item.unit_price),
    lineTotal: roundMoney(item.line_total),
  }));

  const orderTotal = roundMoney(header.order_total);
  const summaryText =
    `Order ${header.order_id} (${header.order_date}, status: ${header.status}) — ` +
    `${header.customer_name} [${header.customer_id}, ${header.city}]: PKR ${orderTotal.toFixed(2)} ` +
    `(${header.line_count} item${header.line_count === 1 ? "" : "s"}, ${header.total_units} units)\n` +
    items
      .map(
        (l) =>
          `- ${l.productName} [${l.sku}]: ${l.quantity} × PKR ${l.unitPrice.toFixed(2)} = PKR ${l.lineTotal.toFixed(2)}`,
      )
      .join("\n");

  return {
    organizationId: orgId,
    orderId: header.order_id,
    orderDate: header.order_date,
    status: header.status,
    customerId: header.customer_id,
    customerName: header.customer_name,
    city: header.city,
    lineCount: header.line_count,
    totalUnits: header.total_units,
    orderTotal,
    items,
    summaryText,
  };
}
