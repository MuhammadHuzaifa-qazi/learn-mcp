import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type CallerContext } from "./auth";
import { forTenant, resolveWorkerDbConnectionString } from "./db/client";
import {
  CREATABLE_ORDER_STATUSES,
  createOrder,
  listOrders,
  ORDER_STATUSES,
  SUMMARY_DIMENSIONS,
  ToolValidationError,
} from "./production-tools";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareDatabaseDesigns,
  describeSalesSchema,
  DESIGN_COMPARISONS,
  getSalesSummary,
} from "./sales-queries";

const companyMemberSchema = z.object({
  userId: z.string().describe("Unique user ID of the company member."),
  name: z.string().describe("Display name of the company member."),
  email: z.string().describe("Work email address of the company member."),
  role: z
    .enum(["admin", "member"])
    .describe("Current company role looked up in D1 ('admin' or 'member')."),
  joinedAt: z
    .string()
    .describe("ISO 8601 UTC timestamp when the member joined the company."),
});

const schemaColumnOutputSchema = z.object({
  name: z.string().describe("Column name."),
  dataType: z.string().describe("PostgreSQL data type."),
  nullable: z.boolean().describe("Whether NULL values are permitted."),
  defaultValue: z
    .string()
    .nullable()
    .describe("SQL default expression, or null when none is defined."),
});

const schemaForeignKeyOutputSchema = z.object({
  constraintName: z.string().describe("PostgreSQL foreign-key constraint name."),
  columns: z
    .array(z.string())
    .describe("Local referencing columns (always beginning with org_id)."),
  referencedTable: z
    .string()
    .describe("Target schema-qualified table name."),
  referencedColumns: z
    .array(z.string())
    .describe("Target primary-key columns (always beginning with org_id)."),
  onDelete: z
    .string()
    .describe("ON DELETE action enforced by PostgreSQL (RESTRICT or CASCADE)."),
});

const schemaTableOutputSchema = z.object({
  schema: z.string().describe("PostgreSQL schema ('public' or 'staging')."),
  table: z.string().describe("Table name."),
  normalFormStage: z
    .string()
    .describe("Normal-form stage ('3NF', '2NF', '1NF', or 'Unnormalized (0NF)')."),
  purpose: z.string().describe("Role of this table in the Stockroom sales design."),
  companyRowCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Number of rows owned by the signed-in user's company (org_id)."),
  primaryKey: z
    .array(z.string())
    .describe("Ordered primary-key columns."),
  uniqueConstraints: z
    .array(z.array(z.string()))
    .describe("Additional unique key column groups."),
  foreignKeys: z
    .array(schemaForeignKeyOutputSchema)
    .describe("Foreign keys linking this table to parent tables."),
  checkConstraints: z
    .array(z.string())
    .describe("CHECK constraint definitions enforced by PostgreSQL."),
  columns: z
    .array(schemaColumnOutputSchema)
    .describe("Ordered table columns and types."),
});

const orderLineOutputSchema = z.object({
  productId: z.string().describe("Canonical product ID."),
  sku: z.string().describe("Product SKU code."),
  productName: z.string().describe("Product display name."),
  quantity: z.number().int().positive().describe("Units ordered on this line."),
  unitPrice: z
    .number()
    .nonnegative()
    .describe("Contractual sale-time unit price in PKR."),
  lineTotal: z
    .number()
    .nonnegative()
    .describe("Line subtotal (`quantity * unitPrice`) in PKR."),
});

const orderPageItemOutputSchema = z.object({
  orderId: z.string().describe("Unique order ID within the caller's company."),
  orderDate: z.string().describe("Order calendar date (`YYYY-MM-DD`)."),
  status: z
    .enum(ORDER_STATUSES)
    .describe("Order lifecycle status ('pending', 'paid', 'shipped', or 'cancelled')."),
  customerId: z.string().describe("Customer ID (`CUST-...`)."),
  customerName: z.string().describe("Customer display name."),
  city: z.string().describe("Customer's current city in 3NF `customers`."),
  lineCount: z.number().int().nonnegative().describe("Number of distinct product lines."),
  totalUnits: z.number().int().nonnegative().describe("Total units across all lines."),
  orderTotal: z.number().nonnegative().describe("Order total in PKR."),
  items: z
    .array(orderLineOutputSchema)
    .describe("Order line items with sale-time unit prices."),
});

/**
 * Formats tool failures safely without ever leaking raw SQL errors, database row
 * contents, or connection credentials (Book Lesson 19.10).
 */
function handleToolError(action: string, err: unknown) {
  if (err instanceof ToolValidationError) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: err.message,
        },
      ],
    };
  }

  const configDetail =
    err instanceof Error && err.message.startsWith("Database connection")
      ? ` (${err.message})`
      : "";

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Could not ${action} because the Stockroom database could not complete the request${configDetail}. ` +
          `Verify Hyperdrive / local database configuration and confirm migrations have been applied with npm run db:migrate.`,
      },
    ],
  };
}

function formatSchemaSummaryText(
  orgName: string,
  result: Awaited<ReturnType<typeof describeSalesSchema>>,
): string {
  const lines = result.tables.map((t) => {
    const pk = t.primaryKey.length > 0 ? `PK(${t.primaryKey.join(", ")})` : "no PK";
    const fks =
      t.foreignKeys.length > 0
        ? `; FKs: ${t.foreignKeys
            .map(
              (fk) =>
                `(${fk.columns.join(", ")}) -> ${fk.referencedTable}(${fk.referencedColumns.join(", ")})`,
            )
            .join(", ")}`
        : "";
    const cols = t.columns
      .map((c) => `${c.name}:${c.dataType}${c.nullable ? "?" : ""}`)
      .join(", ");
    return (
      `- ${t.schema}.${t.table} [${t.normalFormStage}, ${t.companyRowCount} company rows] — ${pk}${fks}\n` +
      `  Purpose: ${t.purpose}\n` +
      `  Columns: ${cols}`
    );
  });

  return (
    `Stockroom sales schema for "${orgName}" (${result.tables.length} tables):\n` +
    `${result.designSummary}\n\n` +
    lines.join("\n")
  );
}

/**
 * Builds a fresh per-request MCP server bound to the verified `caller`.
 *
 * Security & production guarantees (Step 06):
 * - `caller.orgId` and `caller.userId` come exclusively from the verified OAuth JWT,
 *   and `caller.role` is re-checked in D1 (`env.DB`) on every request.
 * - Worker Postgres calls connect through Cloudflare Hyperdrive (`env.HYPERDRIVE`,
 *   query caching disabled) as the least-privilege `stockroom_app` (`NOBYPASSRLS`) role.
 * - Every Postgres tool executes inside `forTenant(tenantCtx, fn)`, which opens a
 *   transaction and calls `set_config('app.tenant_id', $1, true)` so forced Row-Level
 *   Security isolates every company's rows without leaking across pooled connections.
 */
export function createServer(env: Env, caller: CallerContext): McpServer {
  const tenantCtx = {
    connectionString: resolveWorkerDbConnectionString(env),
    orgId: caller.orgId,
  };

  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "1.0.0",
    },
    {
      instructions:
        `Signed-in Stockroom production sales server for company "${caller.orgName}". ` +
        `Use list_orders to filter and page through orders with cursor pagination; ` +
        `use get_sales_summary for compact totals by month, product, or customer; ` +
        `use create_order to record a new validated order and its lines in one transaction; ` +
        `use describe_schema, answer_business_question, and compare_designs for schema inspection and deeper analytics.`,
    },
  );

  // ---- 1. list_orders (Step 06 paginated & filtered read tool) -------------
  server.registerTool(
    "list_orders",
    {
      title: "List orders (filtered & paginated)",
      description:
        "List orders for the signed-in user's Stockroom company with optional date-range, " +
        "customer, product, and status filters, ordered newest-first (`order_date DESC, order_id DESC`) " +
        "with keyset cursor pagination (`nextCursor`). Keeps each response page compact for the model's " +
        "context window. Does not compute multi-month revenue rollups or create orders — use " +
        "get_sales_summary for grouped totals or create_order to record a new order.",
      inputSchema: z.object({
        dateFrom: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "Optional inclusive start date in YYYY-MM-DD format (for example '2026-06-01').",
          ),
        dateTo: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "Optional inclusive end date in YYYY-MM-DD format (for example '2026-12-31').",
          ),
        customer: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional customer filter: matches an exact customerId (e.g. 'CUST-01') or a case-insensitive substring of customer name or email (e.g. 'Tariq').",
          ),
        product: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional product filter: returns orders containing an exact productId/SKU (e.g. 'SKU-OIL-5L') or a case-insensitive substring of product name (e.g. 'Cooking Oil').",
          ),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe(
            "Optional order status filter: 'pending', 'paid', 'shipped', or 'cancelled'.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(5)
          .describe(
            "Page size (1 to 25). Defaults to 5 orders per page to keep responses small.",
          ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "Opaque pagination cursor from a previous `list_orders` response's `nextCursor`. Omit to fetch the first page.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        appliedFilters: z.object({
          dateFrom: z.string().nullable().describe("Applied start date or null."),
          dateTo: z.string().nullable().describe("Applied end date or null."),
          customer: z.string().nullable().describe("Applied customer filter or null."),
          product: z.string().nullable().describe("Applied product filter or null."),
          status: z
            .enum(ORDER_STATUSES)
            .nullable()
            .describe("Applied order status filter or null."),
          limit: z.number().int().describe("Requested page size."),
        }),
        returnedCount: z
          .number()
          .int()
          .nonnegative()
          .describe("Number of orders returned in this page."),
        hasMore: z
          .boolean()
          .describe("True when additional orders exist after this page."),
        nextCursor: z
          .string()
          .nullable()
          .describe(
            "Opaque cursor to pass as `cursor` on the next `list_orders` call, or null at the end of results.",
          ),
        orders: z
          .array(orderPageItemOutputSchema)
          .describe("Orders in this page with line items."),
        summaryText: z
          .string()
          .describe("Concise human-readable page summary."),
      }),
      annotations: {
        title: "List orders (filtered & paginated)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ dateFrom, dateTo, customer, product, status, limit, cursor }) => {
      try {
        const result = await forTenant(tenantCtx, (client) =>
          listOrders(client, caller.orgId, {
            ...(dateFrom !== undefined ? { dateFrom } : {}),
            ...(dateTo !== undefined ? { dateTo } : {}),
            ...(customer !== undefined ? { customer } : {}),
            ...(product !== undefined ? { product } : {}),
            ...(status !== undefined ? { status } : {}),
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
          }),
        );
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError("list orders", err);
      }
    },
  );

  // ---- 2. get_sales_summary (Step 06 grouped totals read tool) -------------
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Return compact paid-and-shipped Stockroom sales totals grouped by `month`, `product`, " +
        "or `customer` for the signed-in user's company, with optional year or date-range filters. " +
        "Returns both overall window totals and up to `limit` grouped rows so results fit comfortably " +
        "in context. Does not return individual order line pages — use list_orders to browse orders.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_DIMENSIONS)
          .describe(
            "Dimension to group paid/shipped sales totals by: 'month', 'product', or 'customer'.",
          ),
        year: z
          .number()
          .int()
          .min(2020)
          .max(2035)
          .optional()
          .describe(
            "Optional four-digit calendar year filter (for example 2026).",
          ),
        dateFrom: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "Optional inclusive start date in YYYY-MM-DD format.",
          ),
        dateTo: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "Optional inclusive end date in YYYY-MM-DD format.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe(
            "Maximum grouped rows to return (1 to 25). Defaults to 12 so a full year of months fits in one call.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        groupBy: z
          .enum(SUMMARY_DIMENSIONS)
          .describe("Grouping dimension applied ('month', 'product', or 'customer')."),
        appliedFilters: z.object({
          year: z.number().int().nullable().describe("Applied year filter or null."),
          dateFrom: z.string().nullable().describe("Applied start date or null."),
          dateTo: z.string().nullable().describe("Applied end date or null."),
          limit: z.number().int().describe("Maximum grouped rows requested."),
        }),
        totals: z.object({
          orderCount: z
            .number()
            .int()
            .nonnegative()
            .describe("Total paid/shipped orders matching the selected date window."),
          unitsSold: z
            .number()
            .int()
            .nonnegative()
            .describe("Total units sold across the selected date window."),
          totalRevenue: z
            .number()
            .nonnegative()
            .describe("Total paid/shipped revenue in PKR across the selected date window."),
        }),
        rowCount: z
          .number()
          .int()
          .nonnegative()
          .describe("Number of grouped rows returned."),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Grouped summary rows for the requested dimension."),
        summaryText: z
          .string()
          .describe("Concise human-readable sales summary."),
      }),
      annotations: {
        title: "Get sales summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, year, dateFrom, dateTo, limit }) => {
      try {
        const result = await forTenant(tenantCtx, (client) =>
          getSalesSummary(client, caller.orgId, {
            groupBy,
            ...(year !== undefined ? { year } : {}),
            ...(dateFrom !== undefined ? { dateFrom } : {}),
            ...(dateTo !== undefined ? { dateTo } : {}),
            limit,
          }),
        );
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError(`compute sales summary by ${groupBy}`, err);
      }
    },
  );

  // ---- 3. create_order (Step 06 transactional write tool) ------------------
  server.registerTool(
    "create_order",
    {
      title: "Create sales order",
      description:
        "Create a new Stockroom sales order and all of its line items in a single database " +
        "transaction for the signed-in user's company, automatically copying each product's " +
        "current `catalog_price` into `order_items.unit_price`. Validates customer and product " +
        "IDs strictly within the caller's company and rolls back the entire transaction if any " +
        "line fails. Does not delete or overwrite existing orders.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "customerId may only contain letters, digits, hyphens, and underscores (for example 'CUST-01').",
          )
          .describe(
            "Customer ID belonging to your company (for example 'CUST-01' or 'CUST-07').",
          ),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(
                  /^[A-Za-z0-9_-]+$/,
                  "productId/SKU may only contain letters, digits, hyphens, and underscores (for example 'SKU-OIL-5L').",
                )
                .describe(
                  "Active catalog product ID or SKU belonging to your company (for example 'SKU-OIL-5L' or 'SKU-SAFFRON-50G').",
                ),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10_000)
                .describe("Positive integer unit quantity (1 to 10,000)."),
            }),
          )
          .min(1)
          .max(50)
          .describe(
            "One to 50 distinct product line items to include on the order. Unit prices are copied server-side from your product catalog.",
          ),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "Optional order date in YYYY-MM-DD format. Defaults to today's UTC date when omitted.",
          ),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .default("pending")
          .describe(
            "Initial order status ('pending', 'paid', or 'shipped'). Defaults to 'pending'.",
          ),
        orderId: z
          .string()
          .trim()
          .regex(
            /^ORD-[A-Za-z0-9_-]{2,32}$/,
            "orderId must start with 'ORD-' followed by 2–32 letters, digits, hyphens, or underscores.",
          )
          .optional()
          .describe(
            "Optional custom order ID starting with 'ORD-'. Omit to generate a unique order ID automatically.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        createdByUserId: z
          .string()
          .describe("Signed-in user ID who recorded the order."),
        orderId: z.string().describe("Created order ID (`ORD-...`)."),
        orderDate: z.string().describe("Order date (`YYYY-MM-DD`)."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .describe("Recorded order status."),
        customerId: z.string().describe("Customer ID on the order."),
        customerName: z.string().describe("Customer display name."),
        city: z.string().describe("Customer city."),
        lineCount: z.number().int().positive().describe("Number of order lines inserted."),
        totalUnits: z.number().int().positive().describe("Total units ordered."),
        orderTotal: z
          .number()
          .nonnegative()
          .describe("Total order value in PKR computed from copied catalog prices."),
        items: z
          .array(orderLineOutputSchema)
          .describe("Inserted order lines with copied `unitPrice` values."),
        summaryText: z
          .string()
          .describe("Confirmation summary including the new order ID and totals."),
      }),
      annotations: {
        title: "Create sales order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, items, orderDate, status, orderId }) => {
      try {
        const created = await forTenant(tenantCtx, (client) =>
          createOrder(client, caller.orgId, caller.userId, {
            customerId,
            items,
            ...(orderDate !== undefined ? { orderDate } : {}),
            status,
            ...(orderId !== undefined ? { orderId } : {}),
          }),
        );
        return {
          content: [{ type: "text", text: created.summaryText }],
          structuredContent: created,
        };
      } catch (err) {
        return handleToolError("create the order", err);
      }
    },
  );

  // ---- 4. describe_schema (carried over from Step 05, via forTenant) -------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect the Stockroom Neon Postgres database design: tables, columns, primary keys, " +
        "composite `(org_id, ...)` foreign keys, unique/check constraints, normal-form notes, " +
        "and row counts owned by the signed-in user's company. Does not return sample data rows " +
        "or compute revenue totals — use get_sales_summary or list_orders for sales records.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .default(false)
          .describe(
            "Set true to also include `staging.flat_sales`, `staging.sales_1nf`, and the 2NF staging tables alongside the 3NF `public` tables. Defaults to false to keep output concise.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        designSummary: z
          .string()
          .describe("High-level summary of the 3NF multi-tenant design."),
        tables: z
          .array(schemaTableOutputSchema)
          .describe("Metadata for each inspected table, with no sample rows."),
      }),
      annotations: {
        title: "Describe sales database schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeStaging }) => {
      try {
        const result = await forTenant(tenantCtx, (client) =>
          describeSalesSchema(client, caller.orgId, includeStaging),
        );
        return {
          content: [
            {
              type: "text",
              text: formatSchemaSummaryText(caller.orgName, result),
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError("describe the sales database schema", err);
      }
    },
  );

  // ---- 5. answer_business_question (Step 05 analytics, via forTenant) ------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a Stockroom sales business question",
      description:
        "Answer one of ten named Stockroom sales questions (`monthly_revenue`, `top_products_by_revenue`, " +
        "`top_customers_by_spend`, `revenue_by_category`, `revenue_by_city`, `recent_orders`, " +
        "`unsold_products`, `customers_without_orders`, `price_change_impact`, `order_status_breakdown`) " +
        "using a fixed, parameterized SQL query over the 3NF tables scoped to the signed-in user's company. " +
        "Does not accept raw SQL and does not create orders — use list_orders for cursor pagination or " +
        "create_order to record a new sale.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named business question to run: monthly_revenue, top_products_by_revenue, top_customers_by_spend, revenue_by_category, revenue_by_city, recent_orders, unsold_products, customers_without_orders, price_change_impact, or order_status_breakdown.",
          ),
        year: z
          .number()
          .int()
          .min(2020)
          .max(2035)
          .optional()
          .describe(
            "Optional four-digit calendar year filter (for example 2026) on order_date. Omit to include all years.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe(
            "Maximum number of result rows to return (1 to 25). Defaults to 12 so a full year of monthly_revenue fits in one call.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        question: z.enum(BUSINESS_QUESTIONS).describe("Executed question identifier."),
        questionTitle: z.string().describe("Human-readable title of the metric."),
        appliedFilters: z.object({
          year: z.number().int().nullable().describe("Applied year filter, or null."),
          limit: z.number().int().describe("Maximum rows requested."),
        }),
        rowCount: z.number().int().nonnegative().describe("Number of rows returned."),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Typed result rows for the requested business question."),
        summaryText: z.string().describe("Concise human-readable summary of the answer."),
      }),
      annotations: {
        title: "Answer a Stockroom sales business question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, year, limit }) => {
      try {
        const result = await forTenant(tenantCtx, (client) =>
          answerBusinessQuestion(client, caller.orgId, question, {
            ...(year !== undefined ? { year } : {}),
            limit,
          }),
        );
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError(`answer business question "${question}"`, err);
      }
    },
  );

  // ---- 6. compare_designs (Step 05 normalization comparison, via forTenant) -
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs 3NF schema",
      description:
        "Run the same check against the unnormalized `staging.flat_sales` spreadsheet and the " +
        "normalized 3NF `public` tables for the signed-in user's company (`customer_cities`, " +
        "`revenue_by_city`, `top_products`, or `catalog_and_customer_coverage`), returning both " +
        "result sets and explaining the exact 1NF, 2NF, and 3NF update, insert, and delete anomalies. " +
        "Does not accept arbitrary SQL and does not modify data.",
      inputSchema: z.object({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe(
            "Comparison to run: `customer_cities` (shows customers with multiple cities in flat_sales), `revenue_by_city` (shows city revenue drift and multi-product cell failures), `top_products` (shows packed cells and product name drift), or `catalog_and_customer_coverage` (shows insert and delete anomalies).",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe("Executed comparison identifier."),
        title: z.string().describe("Headline describing what was compared."),
        flatDesignRows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Result rows computed from `staging.flat_sales`."),
        normalizedDesignRows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Result rows computed from the normalized 3NF `public` tables."),
        anomaliesDetected: z
          .array(z.string())
          .describe("Concrete normalization anomalies proven by the two result sets."),
        explanation: z
          .string()
          .describe("Plain-English explanation of why the two designs differ."),
      }),
      annotations: {
        title: "Compare flat spreadsheet vs 3NF schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      try {
        const result = await forTenant(tenantCtx, (client) =>
          compareDatabaseDesigns(client, caller.orgId, comparison),
        );

        const textLines = [
          `${result.title}`,
          `${result.explanation}`,
          "",
          "Anomalies detected:",
          ...(result.anomaliesDetected.length > 0
            ? result.anomaliesDetected.map((a) => `- ${a}`)
            : ["- None (no company data seeded yet)."]),
          "",
          `Flat spreadsheet rows (${result.flatDesignRows.length}): ${JSON.stringify(result.flatDesignRows)}`,
          `Normalized 3NF rows (${result.normalizedDesignRows.length}): ${JSON.stringify(result.normalizedDesignRows)}`,
        ];

        return {
          content: [{ type: "text", text: textLines.join("\n") }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError(`run design comparison "${comparison}"`, err);
      }
    },
  );

  // ---- 7. list_company_members (admin-only D1 roster from Step 04) ---------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members and roles in the signed-in user's Stockroom company from D1. " +
        "Restricted to company admins; returns a 403 Forbidden error when called by a " +
        "non-admin member. Does not query sales records — use list_orders or get_sales_summary for sales data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string().describe("ID of the signed-in user's company."),
        organizationName: z
          .string()
          .describe("Display name of the signed-in user's company."),
        callerRole: z
          .enum(["admin", "member"])
          .describe("Verified live role of the caller in D1."),
        members: z
          .array(companyMemberSchema)
          .describe("Members belonging to the caller's company."),
      }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                `403 Forbidden: list_company_members requires the "admin" role in "${caller.orgName}", ` +
                `but your current role is "${caller.role}". Ask a company admin if you need the member roster.`,
            },
          ],
        };
      }

      try {
        const members = await listCompanyMembers(env.DB, caller.orgId);
        const output = {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          callerRole: caller.role,
          members,
        };
        const lines = members.map(
          (m) => `- ${m.name} <${m.email}> — role: ${m.role} (userId: ${m.userId})`,
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Company "${caller.orgName}" (${members.length} ${members.length === 1 ? "member" : "members"}):\n` +
                lines.join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: "Could not list company members because the auth database is temporarily unavailable.",
            },
          ],
        };
      }
    },
  );

  return server;
}
