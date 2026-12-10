import { ToolValidationError } from "./production-tools";
import {
  createTenantEnvelope,
  verifyTenantEnvelope,
  type DatabaseBindingName,
  type IsolationTier,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { withTenantDb, type TenantRouterBindings } from "./tenant-router";

/**
 * Step 15: durable year-end sales reports with Cloudflare Workflows.
 *
 * This module owns everything that touches the `public.sales_reports` table and
 * the `SALES_REPORT_WORKFLOW` binding:
 * - the producer tool path (`startSalesReport`),
 * - the status tool (`getSalesReportStatus`),
 * - the approval tool (`approveSalesReport`),
 * - the small, idempotent DB helpers the Workflow calls from inside its steps.
 *
 * The Workflow class itself lives in `sales-report-workflow.ts`, so this file
 * never imports `cloudflare:workers` and stays easy to test with a plain client.
 */

export const SALES_REPORT_WORKFLOW_NAME =
  "learn-mcp-step-18-generate-sales-report";
export const SALES_REPORT_APPROVAL_EVENT_TYPE = "report-approval";

/** Orders read per Workflow step. Keeps every step result far below 1 MiB. */
export const SALES_REPORT_PAGE_SIZE = 200;

/** 40 pages x 200 orders = 10,000 orders per report (well under the 1,024-step limit). */
export const MAX_SALES_REPORT_PAGES = 40;
export const MAX_SALES_REPORT_ORDERS =
  SALES_REPORT_PAGE_SIZE * MAX_SALES_REPORT_PAGES;

/** How long a manager has to approve a report before the run expires. */
export const SALES_REPORT_APPROVAL_TIMEOUT = "2 days";

/** How many product and customer rows the finished report keeps. */
export const MAX_REPORT_TOP_ROWS = 10;

export const SALES_REPORT_STATUSES = [
  "running",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;

export type SalesReportStatus = (typeof SALES_REPORT_STATUSES)[number];

export interface SalesReportEnv extends TenantRouterBindings {
  DB: D1Database;
  SALES_REPORT_WORKFLOW: Workflow;
}

/**
 * Parameters carried by the Workflow instance. The tenant envelope travels with
 * every run and is re-verified in D1 inside each step before any data is read or
 * written (Book Lesson 18.14).
 */
export interface SalesReportWorkflowParams {
  reportId: string;
  year: number;
  currency: string;
  envelope: TenantEnvelope;
}

export interface SalesReportMonthTotal {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesReportProductTotal {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesReportCustomerTotal {
  customerId: string;
  customerName: string;
  city: string;
  orderCount: number;
  unitsBought: number;
  spend: number;
  lastOrderDate: string;
}

/**
 * Compact, JSON-serializable summary saved to `sales_reports.totals` when the
 * Workflow finishes reading. Raw order rows never leave Neon.
 */
export interface SalesReportTotals {
  year: number;
  currency: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
  months: SalesReportMonthTotal[];
  topProducts: SalesReportProductTotal[];
  topCustomers: SalesReportCustomerTotal[];
}

/** One page of aggregated rows returned by a `read-sales-page-N` Workflow step. */
export interface SalesReportPageResult {
  pageNumber: number;
  ordersInPage: number;
  lastOrderId: string | null;
  hasMore: boolean;
  months: SalesReportMonthTotal[];
  products: SalesReportProductTotal[];
  customers: SalesReportCustomerTotal[];
}

export interface StartSalesReportResult {
  reportId: string;
  year: number;
  status: "running";
  workflowName: string;
  instanceId: string;
  pageSize: number;
  maxOrders: number;
}

export interface SalesReportStatusResult {
  reportId: string;
  year: number;
  status: SalesReportStatus;
  workflowStatus: string;
  workflowError: string | null;
  currentStep: string;
  pagesProcessed: number;
  ordersScanned: number;
  currency: string;
  requestedByUserId: string;
  approvedByUserId: string | null;
  approvalDecision: "approved" | "rejected" | null;
  approvalNote: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  finished: boolean;
  totals: SalesReportTotals | null;
  summaryText: string;
}

export interface ApproveSalesReportResult {
  reportId: string;
  decision: "approved" | "rejected";
  status: "approval_sent";
}

export interface SalesReportApprovalPayload {
  approved: boolean;
  approvedByUserId: string;
  note?: string;
}

function roundMoney(value: unknown): number {
  return Math.round(Number(value ?? 0) * 100) / 100;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseJsonTotals(raw: unknown): SalesReportTotals | null {
  if (!raw) {
    return null;
  }
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as SalesReportTotals;
    } catch {
      return null;
    }
  }
  return raw as SalesReportTotals;
}

/**
 * Reads one keyset page of paid/shipped orders for `year` and aggregates it by
 * month, product and customer inside SQL. Each page is a pure read, so replaying
 * the same step returns the same answer and never double-counts.
 */
export async function readSalesReportPage(
  env: SalesReportEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  input: {
    pageNumber: number;
    year: number;
    afterOrderId: string | null;
    pageSize?: number;
  },
): Promise<SalesReportPageResult> {
  const pageSize = input.pageSize ?? SALES_REPORT_PAGE_SIZE;

  return withTenantDb(env, ctx, async (client) => {
    // Fetch one extra order so the Workflow learns whether another page exists
    // without trusting a count that may go stale between reads.
    const orderRes = await client.query<{ order_id: string }>(
      `SELECT order_id
       FROM public.orders
       WHERE org_id = $1
         AND status IN ('paid', 'shipped')
         AND order_date >= make_date($2::int, 1, 1)
         AND order_date < make_date($2::int + 1, 1, 1)
         AND ($3::text IS NULL OR order_id > $3::text)
       ORDER BY order_id ASC
       LIMIT $4`,
      [ctx.orgId, input.year, input.afterOrderId, pageSize + 1],
    );

    const hasMore = orderRes.rows.length > pageSize;
    const pageOrderIds = orderRes.rows.slice(0, pageSize).map((r) => r.order_id);
    const lastOrderId = pageOrderIds[pageOrderIds.length - 1] ?? null;

    if (pageOrderIds.length === 0) {
      return {
        pageNumber: input.pageNumber,
        ordersInPage: 0,
        lastOrderId: null,
        hasMore: false,
        months: [],
        products: [],
        customers: [],
      };
    }

    const [monthsRes, productsRes, customersRes] = await Promise.all([
      client.query<{
        month: string;
        order_count: number;
        units_sold: number;
        revenue: string;
      }>(
        `SELECT
           to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           count(DISTINCT o.order_id)::int AS order_count,
           COALESCE(sum(oi.quantity), 0)::int AS units_sold,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(14,2) AS revenue
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
         GROUP BY 1
         ORDER BY 1 ASC`,
        [ctx.orgId, pageOrderIds],
      ),
      client.query<{
        product_id: string;
        sku: string;
        product_name: string;
        category_name: string;
        order_count: number;
        units_sold: number;
        revenue: string;
      }>(
        `SELECT
           p.product_id,
           p.sku,
           p.name AS product_name,
           cat.name AS category_name,
           count(DISTINCT o.order_id)::int AS order_count,
           COALESCE(sum(oi.quantity), 0)::int AS units_sold,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(14,2) AS revenue
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN public.categories cat
           ON cat.org_id = p.org_id AND cat.category_id = p.category_id
         WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
         GROUP BY p.product_id, p.sku, p.name, cat.name
         ORDER BY revenue DESC, p.sku ASC`,
        [ctx.orgId, pageOrderIds],
      ),
      client.query<{
        customer_id: string;
        customer_name: string;
        city: string;
        order_count: number;
        units_bought: number;
        spend: string;
        last_order_date: string;
      }>(
        `SELECT
           c.customer_id,
           c.name AS customer_name,
           c.city,
           count(DISTINCT o.order_id)::int AS order_count,
           COALESCE(sum(oi.quantity), 0)::int AS units_bought,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(14,2) AS spend,
           to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order_date
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN public.customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
         GROUP BY c.customer_id, c.name, c.city
         ORDER BY spend DESC, c.customer_id ASC`,
        [ctx.orgId, pageOrderIds],
      ),
    ]);

    return {
      pageNumber: input.pageNumber,
      ordersInPage: pageOrderIds.length,
      lastOrderId,
      hasMore,
      months: monthsRes.rows.map((r) => ({
        month: r.month,
        orderCount: r.order_count,
        unitsSold: r.units_sold,
        revenue: roundMoney(r.revenue),
      })),
      products: productsRes.rows.map((r) => ({
        productId: r.product_id,
        sku: r.sku,
        productName: r.product_name,
        categoryName: r.category_name,
        orderCount: r.order_count,
        unitsSold: r.units_sold,
        revenue: roundMoney(r.revenue),
      })),
      customers: customersRes.rows.map((r) => ({
        customerId: r.customer_id,
        customerName: r.customer_name,
        city: r.city,
        orderCount: r.order_count,
        unitsBought: r.units_bought,
        spend: roundMoney(r.spend),
        lastOrderDate: r.last_order_date,
      })),
    };
  });
}

/**
 * Merges every page's aggregates into one report. Pure function: same pages in,
 * same totals out, which makes the `merge-page-totals` Workflow step safe to
 * replay.
 */
export function mergeSalesReportPages(
  year: number,
  currency: string,
  pages: SalesReportPageResult[],
): SalesReportTotals {
  const months = new Map<string, SalesReportMonthTotal>();
  const products = new Map<string, SalesReportProductTotal>();
  const customers = new Map<string, SalesReportCustomerTotal>();
  let orderCount = 0;

  for (const page of pages) {
    orderCount += page.ordersInPage;

    for (const month of page.months) {
      const existing = months.get(month.month);
      if (!existing) {
        months.set(month.month, { ...month });
      } else {
        existing.orderCount += month.orderCount;
        existing.unitsSold += month.unitsSold;
        existing.revenue = roundMoney(existing.revenue + month.revenue);
      }
    }

    for (const product of page.products) {
      const existing = products.get(product.productId);
      if (!existing) {
        products.set(product.productId, { ...product });
      } else {
        existing.orderCount += product.orderCount;
        existing.unitsSold += product.unitsSold;
        existing.revenue = roundMoney(existing.revenue + product.revenue);
      }
    }

    for (const customer of page.customers) {
      const existing = customers.get(customer.customerId);
      if (!existing) {
        customers.set(customer.customerId, { ...customer });
      } else {
        existing.orderCount += customer.orderCount;
        existing.unitsBought += customer.unitsBought;
        existing.spend = roundMoney(existing.spend + customer.spend);
        if (customer.lastOrderDate > existing.lastOrderDate) {
          existing.lastOrderDate = customer.lastOrderDate;
        }
      }
    }
  }

  const monthRows = Array.from(months.values()).sort((a, b) =>
    a.month.localeCompare(b.month),
  );
  const unitsSold = monthRows.reduce((sum, m) => sum + m.unitsSold, 0);
  const revenue = roundMoney(monthRows.reduce((sum, m) => sum + m.revenue, 0));

  return {
    year,
    currency,
    orderCount,
    unitsSold,
    revenue,
    months: monthRows,
    topProducts: Array.from(products.values())
      .sort((a, b) => b.revenue - a.revenue || a.sku.localeCompare(b.sku))
      .slice(0, MAX_REPORT_TOP_ROWS),
    topCustomers: Array.from(customers.values())
      .sort((a, b) => b.spend - a.spend || a.customerId.localeCompare(b.customerId))
      .slice(0, MAX_REPORT_TOP_ROWS),
  };
}

export function buildSalesReportSummaryText(
  totals: SalesReportTotals,
): string {
  const money = (value: number) =>
    `${totals.currency} ${value.toFixed(2)}`;

  const lines = [
    `${totals.year} sales report: ${money(totals.revenue)} across ${totals.orderCount} paid/shipped orders (${totals.unitsSold} units).`,
  ];

  if (totals.months.length > 0) {
    lines.push("Monthly revenue:");
    for (const month of totals.months) {
      lines.push(
        `  - ${month.month}: ${money(month.revenue)} (${month.orderCount} orders, ${month.unitsSold} units)`,
      );
    }
  } else {
    lines.push("This company has no paid or shipped orders for that year yet.");
  }

  if (totals.topProducts.length > 0) {
    lines.push(`Top ${totals.topProducts.length} products by revenue:`);
    for (const product of totals.topProducts) {
      lines.push(
        `  - ${product.productName} [${product.sku}] (${product.categoryName}): ${money(product.revenue)} (${product.unitsSold} units)`,
      );
    }
  }

  if (totals.topCustomers.length > 0) {
    lines.push(`Top ${totals.topCustomers.length} customers by spend:`);
    for (const customer of totals.topCustomers) {
      lines.push(
        `  - ${customer.customerName} (${customer.city}): ${money(customer.spend)} across ${customer.orderCount} orders`,
      );
    }
  }

  return lines.join("\n");
}

async function lookupTenantDbTarget(
  db: D1Database,
  orgId: string,
): Promise<
  | (Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> & {
      tenantStatus: string;
    })
  | null
> {
  const row = await db
    .prepare(
      `SELECT
         o."id" AS orgId,
         COALESCE(t."tier", 'shared') AS tier,
         COALESCE(t."database_binding", 'HYPERDRIVE') AS databaseBinding,
         COALESCE(t."status", 'active') AS tenantStatus
       FROM "organization" o
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{
      orgId: string;
      tier: string;
      databaseBinding: string;
      tenantStatus: string;
    }>();

  if (!row) {
    return null;
  }

  const tier: IsolationTier = row.tier === "enterprise" ? "enterprise" : "shared";
  const databaseBinding: DatabaseBindingName =
    row.databaseBinding === "HYPERDRIVE_ENTERPRISE"
      ? "HYPERDRIVE_ENTERPRISE"
      : tier === "enterprise"
        ? "HYPERDRIVE_ENTERPRISE"
        : "HYPERDRIVE";

  return {
    orgId: row.orgId,
    tier,
    databaseBinding,
    tenantStatus: row.tenantStatus,
  };
}

interface FinalizeReportInput {
  status: SalesReportStatus;
  currentStep: string;
  refusalReason?: string | null;
  errorMessage?: string | null;
  approvedByUserId?: string | null;
  approvalDecision?: "approved" | "rejected" | null;
}

/**
 * Ends a run even after its starter or approver lost access. The routing target
 * comes from D1 (`tenants`), never from the caller's token, and the write still
 * runs under forced RLS for the report's company.
 */
async function finalizeReport(
  env: SalesReportEnv,
  orgId: string,
  reportId: string,
  input: FinalizeReportInput,
): Promise<void> {
  const target = await lookupTenantDbTarget(env.DB, orgId);
  if (!target) {
    return;
  }
  await withTenantDb(env, target, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
       SET status = $3,
           current_step = $4,
           refusal_reason = COALESCE($5, refusal_reason),
           error_message = COALESCE($6, error_message),
           approval_decision = COALESCE($7, approval_decision),
           approved_by_user_id = COALESCE($8, approved_by_user_id),
           updated_at = now(),
           completed_at = COALESCE(completed_at, now())
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('cancelled', 'published', 'refused', 'expired')`,
      [
        orgId,
        reportId,
        input.status,
        input.currentStep,
        input.refusalReason ?? null,
        input.errorMessage ?? null,
        input.approvalDecision ?? null,
        input.approvedByUserId ?? null,
      ],
    );
  });
}

/** Marks a run `refused` with a human-readable reason (authority lost). */
export async function refuseSalesReport(
  env: SalesReportEnv,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await finalizeReport(env, orgId, reportId, {
    status: "refused",
    currentStep: "refused",
    refusalReason: reason,
  });
}

/** Marks a run `expired` when the approval event never arrives in time. */
export async function expireSalesReport(
  env: SalesReportEnv,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await finalizeReport(env, orgId, reportId, {
    status: "expired",
    currentStep: "expired",
    errorMessage: reason,
  });
}

/** Records an unexpected failure so status reads explain what happened. */
export async function failSalesReport(
  env: SalesReportEnv,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await finalizeReport(env, orgId, reportId, {
    status: "failed",
    currentStep: "failed",
    errorMessage: reason.slice(0, 2_000),
  });
}

/**
 * Marks the durable task as cancelled before terminating its Workflow. The
 * database update wins the race with a late Workflow replay, so any Worker
 * copy reports the same terminal task state.
 */
export async function cancelSalesReport(
  env: SalesReportEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  reportId: string,
): Promise<boolean> {
  return withTenantDb(env, ctx, async (client) => {
    const result = await client.query(
      `UPDATE public.sales_reports
       SET status = 'cancelled',
           current_step = 'cancelled',
           error_message = 'The MCP task was cancelled by the caller.',
           updated_at = now(),
           completed_at = COALESCE(completed_at, now())
       WHERE org_id = $1 AND report_id = $2
         AND status IN ('running', 'awaiting_approval')`,
      [ctx.orgId, reportId],
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/**
 * Idempotent first step: creates the report row if the producer has not already
 * done so. Replayed Workflow steps hit `ON CONFLICT DO NOTHING`.
 */
export async function createSalesReportRow(
  env: SalesReportEnv,
  ctx: TenantContext,
  input: {
    reportId: string;
    year: number;
    currency: string;
  },
): Promise<void> {
  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `INSERT INTO public.sales_reports (
         org_id, report_id, requested_by_user_id, year, status, current_step, currency
       )
       VALUES ($1, $2, $3, $4, 'running', 'create-report-row', $5)
       ON CONFLICT (org_id, report_id) DO NOTHING`,
      [ctx.orgId, input.reportId, ctx.userId, input.year, input.currency],
    );

    await client.query(
      `UPDATE public.sales_reports
       SET current_step = 'create-report-row',
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [ctx.orgId, input.reportId],
    );
  });
}

export async function updateSalesReportProgress(
  env: SalesReportEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  reportId: string,
  input: {
    currentStep: string;
    pagesProcessed: number;
    ordersScanned: number;
  },
): Promise<void> {
  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
       SET current_step = $3,
           pages_processed = $4,
           orders_scanned = $5,
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [
        ctx.orgId,
        reportId,
        input.currentStep,
        input.pagesProcessed,
        input.ordersScanned,
      ],
    );
  });
}

/** Saves the finished totals and moves the run to `awaiting_approval`. */
export async function saveSalesReportTotals(
  env: SalesReportEnv,
  ctx: TenantContext,
  reportId: string,
  totals: SalesReportTotals,
): Promise<void> {
  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
       SET status = 'awaiting_approval',
           current_step = 'awaiting-approval',
           currency = $3,
           totals = $4::jsonb,
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [ctx.orgId, reportId, totals.currency, JSON.stringify(totals)],
    );
  });
}

/** Publishes the report, but only if it is still awaiting approval. */
export async function publishSalesReport(
  env: SalesReportEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  reportId: string,
  approvedByUserId: string,
): Promise<boolean> {
  return withTenantDb(env, ctx, async (client) => {
    const res = await client.query(
      `UPDATE public.sales_reports
       SET status = 'published',
           current_step = 'published',
           approval_decision = 'approved',
           approved_by_user_id = $3,
           published_at = now(),
           completed_at = now(),
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
      [ctx.orgId, reportId, approvedByUserId],
    );
    if ((res.rowCount ?? 0) > 0) {
      return true;
    }

    // Replay safety: a retried publish step sees the already-published row.
    const check = await client.query<{ status: SalesReportStatus }>(
      `SELECT status FROM public.sales_reports
       WHERE org_id = $1 AND report_id = $2
       LIMIT 1`,
      [ctx.orgId, reportId],
    );
    return check.rows[0]?.status === "published";
  });
}

/**
 * Producer path for `start_sales_report`:
 * 1. Resolves the company's currency under RLS.
 * 2. Inserts the report row (so status works before the Workflow starts).
 * 3. Creates the Workflow instance whose ID is the report ID.
 * 4. Returns the run ID immediately — never waits for the report.
 */
export async function startSalesReport(
  env: SalesReportEnv,
  ctx: TenantContext,
  year: number,
): Promise<StartSalesReportResult> {
  const currency = await withTenantDb(env, ctx, async (client) => {
    const res = await client.query<{ currency: string }>(
      `SELECT currency FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );
    return res.rows[0]?.currency ?? "PKR";
  });

  const reportId = crypto.randomUUID();
  const envelope = createTenantEnvelope(ctx);
  const params: SalesReportWorkflowParams = {
    reportId,
    year,
    currency,
    envelope,
  };

  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `INSERT INTO public.sales_reports (
         org_id, report_id, requested_by_user_id, year, status, current_step, currency
       )
       VALUES ($1, $2, $3, $4, 'running', 'queued', $5)
       ON CONFLICT (org_id, report_id) DO NOTHING`,
      [ctx.orgId, reportId, ctx.userId, year, currency],
    );
  });

  try {
    const instance = await env.SALES_REPORT_WORKFLOW.create({
      id: reportId,
      params,
    });
    return {
      reportId,
      year,
      status: "running",
      workflowName: SALES_REPORT_WORKFLOW_NAME,
      instanceId: instance.id,
      pageSize: SALES_REPORT_PAGE_SIZE,
      maxOrders: MAX_SALES_REPORT_ORDERS,
    };
  } catch (err) {
    await failSalesReport(
      env,
      ctx.orgId,
      reportId,
      `Could not create the Workflow instance: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    ).catch(() => {});
    throw new ToolValidationError(
      "Could not start the sales report job because the Workflow instance could not be created. Check the SALES_REPORT_WORKFLOW binding and retry.",
    );
  }
}

/**
 * Reads a run's status. Scoped to the caller's company by `org_id` plus forced
 * RLS, so a guessed report ID from another company returns `null`.
 */
export async function getSalesReportStatus(
  env: SalesReportEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  reportId: string,
): Promise<SalesReportStatusResult | null> {
  const row = await withTenantDb(env, ctx, async (client) => {
    const res = await client.query<{
      report_id: string;
      year: number;
      status: SalesReportStatus;
      current_step: string;
      pages_processed: number;
      orders_scanned: number;
      currency: string;
      requested_by_user_id: string;
      approved_by_user_id: string | null;
      approval_decision: "approved" | "rejected" | null;
      approval_note: string | null;
      refusal_reason: string | null;
      error_message: string | null;
      created_at: Date | string;
      updated_at: Date | string;
      published_at: Date | string | null;
      totals: unknown;
    }>(
      `SELECT
         report_id,
         year,
         status,
         current_step,
         pages_processed,
         orders_scanned,
         currency,
         requested_by_user_id,
         approved_by_user_id,
         approval_decision,
         approval_note,
         refusal_reason,
         error_message,
         created_at,
         updated_at,
         published_at,
         totals
       FROM public.sales_reports
       WHERE org_id = $1 AND report_id = $2
       LIMIT 1`,
      [ctx.orgId, reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return null;
  }

  // The Workflow's own status is a live view; the Neon row stays authoritative
  // for the step name and the report contents.
  let workflowStatus = "unknown";
  let workflowError: string | null = null;
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
    const live = await instance.status();
    workflowStatus = live.status;
    workflowError = live.error?.message ?? null;
  } catch {
    workflowStatus = "unknown";
    workflowError =
      "Workflow instance is no longer available (it may have passed the plan's retention window).";
  }

  const totals = parseJsonTotals(row.totals);
  const finished =
    row.status === "published" ||
    row.status === "refused" ||
    row.status === "expired" ||
    row.status === "failed" ||
    row.status === "cancelled";

  const header =
    `Sales report ${row.report_id} for ${row.year}: status=${row.status} ` +
    `(workflow=${workflowStatus}, step=${row.current_step}, pages=${row.pages_processed}, orders=${row.orders_scanned}).`;
  let summaryText = header;
  if (row.refusal_reason) {
    summaryText += `\nRefused: ${row.refusal_reason}`;
  }
  if (row.error_message) {
    summaryText += `\nError: ${row.error_message}`;
  }
  if (totals) {
    summaryText += `\n${buildSalesReportSummaryText(totals)}`;
  } else if (row.status === "running") {
    summaryText +=
      "\nThe report is still being built. Call get_report_status again in a little while.";
  }

  return {
    reportId: row.report_id,
    year: row.year,
    status: row.status,
    workflowStatus,
    workflowError,
    currentStep: row.current_step,
    pagesProcessed: row.pages_processed,
    ordersScanned: row.orders_scanned,
    currency: row.currency,
    requestedByUserId: row.requested_by_user_id,
    approvedByUserId: row.approved_by_user_id,
    approvalDecision: row.approval_decision,
    approvalNote: row.approval_note,
    refusalReason: row.refusal_reason,
    errorMessage: row.error_message,
    createdAt: toIso(row.created_at) ?? "",
    updatedAt: toIso(row.updated_at) ?? "",
    publishedAt: toIso(row.published_at),
    finished,
    totals,
    summaryText,
  };
}

/**
 * Approval path for `approve_report` (admin only). Verifies the report is
 * waiting, records the decision, and sends the `report-approval` event to the
 * same-named Workflow instance.
 */
export async function approveSalesReport(
  env: SalesReportEnv,
  ctx: TenantContext,
  input: { reportId: string; approve: boolean; note?: string },
): Promise<ApproveSalesReportResult> {
  if (ctx.role !== "admin") {
    throw new ToolValidationError(
      `Forbidden: approve_report requires the 'admin' role in this company; your role is '${ctx.role}'.`,
    );
  }

  const current = await withTenantDb(env, ctx, async (client) => {
    const res = await client.query<{
      status: SalesReportStatus;
      requested_by_user_id: string;
    }>(
      `SELECT status, requested_by_user_id
       FROM public.sales_reports
       WHERE org_id = $1 AND report_id = $2
       LIMIT 1`,
      [ctx.orgId, input.reportId],
    );
    return res.rows[0] ?? null;
  });

  if (!current) {
    throw new ToolValidationError(
      `Report "${input.reportId}" was not found for your company.`,
    );
  }
  if (current.status !== "awaiting_approval") {
    throw new ToolValidationError(
      `Report "${input.reportId}" is in status '${current.status}', not 'awaiting_approval', so there is nothing to approve yet. Call get_report_status first.`,
    );
  }

  const decision: "approved" | "rejected" = input.approve
    ? "approved"
    : "rejected";
  const payload: SalesReportApprovalPayload = {
    approved: input.approve,
    approvedByUserId: ctx.userId,
    ...(input.note ? { note: input.note } : {}),
  };

  // Record the decision before sending the event. The Workflow can resume and
  // publish within milliseconds, and its publish step only updates rows that are
  // still `awaiting_approval`; writing first means the approver's note is never
  // lost to that race.
  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
       SET approval_decision = $3,
           approval_note = $4,
           approved_by_user_id = $5,
           current_step = 'approval-sending',
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
      [
        ctx.orgId,
        input.reportId,
        decision,
        input.note?.slice(0, 1_000) ?? null,
        ctx.userId,
      ],
    );
  });

  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(input.reportId);
    await instance.sendEvent({
      type: SALES_REPORT_APPROVAL_EVENT_TYPE,
      payload,
    });
  } catch {
    // The event never reached the run, so clear the optimistic decision and let
    // the manager try again instead of leaving a decision with no effect.
    await withTenantDb(env, ctx, async (client) => {
      await client.query(
        `UPDATE public.sales_reports
         SET approval_decision = NULL,
             approval_note = NULL,
             approved_by_user_id = NULL,
             current_step = 'awaiting-approval',
             updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
        [ctx.orgId, input.reportId],
      );
    });
    throw new ToolValidationError(
      `Report "${input.reportId}" is no longer waiting for an approval event (the Workflow instance may have expired). Nothing was approved.`,
    );
  }

  // Best effort: if the Workflow already published, the status is no longer
  // `awaiting_approval` and this update simply matches no rows.
  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
       SET current_step = 'approval-received',
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
      [ctx.orgId, input.reportId],
    );
  });

  return {
    reportId: input.reportId,
    decision,
    status: "approval_sent",
  };
}

/**
 * Exposed for the Workflow's authority step: re-verifies the person named in the
 * approval event right before publishing. Returns `null` if they are no longer
 * an active member of the company.
 */
export async function verifyApproverStillAdmin(
  env: SalesReportEnv,
  envelope: TenantEnvelope,
  approverUserId: string,
): Promise<TenantContext | null> {
  try {
    const live = await verifyTenantEnvelope(env.DB, {
      orgId: envelope.orgId,
      userId: approverUserId,
      requestId: envelope.requestId,
    });
    if (!live || live.role !== "admin") {
      return null;
    }
    return live;
  } catch {
    // A malformed identifier in an event payload is treated as "no authority".
    return null;
  }
}

