import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  acceptedContent,
  inputRequired,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  listCompanyMembers,
  resolveBaseOrigin,
  type AuthInstance,
} from "./auth";
import {
  inviteCompanyMember,
  listUserCompanies,
  removeCompanyMember,
} from "./company-lifecycle";
import {
  FISCAL_MONTHS,
  ForbiddenRoleError,
  getCompanySettings,
  updateCompanySettings,
} from "./company-settings";
import {
  MAX_PLAYBOOK_FIELD_CHARS,
  renderCompanyPlaybookSkillFiles,
  updateCompanyPlaybook,
} from "./company-playbook";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import {
  formatNoteText,
  generateNoteId,
  isValidNoteId,
  listTenantNotes,
  NOTE_CATEGORIES,
  NOTE_PRIORITIES,
  noteSchema,
  readTenantNote,
  saveTenantNote,
  toNoteResourceUri,
  type Note,
} from "./notes";
import {
  assertValidIsoDate,
  CREATABLE_ORDER_STATUSES,
  createOrder,
  getOrderById,
  listOrders,
  loadOrderFormBootstrap,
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
import {
  createEmbedderFromEnv,
  EmbeddingError,
  resolveThreshold,
} from "./embeddings";
import {
  findProductsByMeaning,
  replacePolicyDocument,
  searchPolicyPassages,
} from "./policy-search";
import {
  MAX_DOCUMENT_CHARS,
  PolicyDocumentError,
  splitPolicyDocument,
} from "./policy-text";
import type { TenantContext } from "./tenant";
import { createTenantRouter } from "./tenant-router";
import {
  budgetWidgetRows,
  ORDER_FORM_RESOURCE_URI,
  ORDERS_TABLE_RESOURCE_URI,
  REPORT_CARD_RESOURCE_URI,
  BILLING_PLAN_RESOURCE_URI,
  registerStockroomWidgets,
  SALES_CHART_RESOURCE_URI,
  TASK_STATUS_RESOURCE_URI,
} from "./widgets";
import {
  companyPlaybookSkillPath,
  registerStockroomSkills,
} from "./skills";
import {
  formatRateLimitError,
  getUserStateStub,
  type DraftOrder,
} from "./user-state";
import {
  consumeConfirmationNonce,
  sealConfirmation,
  verifyConfirmation,
} from "./security";
import {
  getImportStatus,
  ImportValidationError,
  startBulkOrderImport,
} from "./order-imports";
import {
  approveSalesReport,
  getSalesReportStatus,
  MAX_SALES_REPORT_ORDERS,
  SALES_REPORT_APPROVAL_TIMEOUT,
  SALES_REPORT_STATUSES,
  startSalesReport,
} from "./sales-reports";
import { enqueueEvents, listRecentEvents } from "./events";
import {
  BILLING_PLANS,
  createCheckoutSession,
  getBillingSnapshot,
  type BillingPlanId,
} from "./billing";

const POLICY_ABSTAIN_MESSAGE =
  "The company's documents do not cover this question. Tell the user plainly that the policies do not cover it " +
  "and suggest asking a manager; do not answer from general knowledge or offer a nearby rule as the answer.";

const PRODUCT_ABSTAIN_MESSAGE =
  "No product description is close enough to this request. Tell the user nothing in the catalog matches.";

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
  primaryKey: z.array(z.string()).describe("Ordered primary-key columns."),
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
    .describe("Contractual sale-time unit price."),
  lineTotal: z
    .number()
    .nonnegative()
    .describe("Line subtotal (`quantity * unitPrice`)."),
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
  orderTotal: z.number().nonnegative().describe("Order total."),
  items: z
    .array(orderLineOutputSchema)
    .describe("Order line items with sale-time unit prices."),
});

const salesReportTotalsOutputSchema = z.object({
  year: z.number().int(),
  currency: z.string(),
  orderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative(),
  revenue: z.number(),
  months: z.array(
    z.object({
      month: z.string(),
      orderCount: z.number().int().nonnegative(),
      unitsSold: z.number().int().nonnegative(),
      revenue: z.number(),
    }),
  ),
  topProducts: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      productName: z.string(),
      categoryName: z.string(),
      orderCount: z.number().int().nonnegative(),
      unitsSold: z.number().int().nonnegative(),
      revenue: z.number(),
    }),
  ),
  topCustomers: z.array(
    z.object({
      customerId: z.string(),
      customerName: z.string(),
      city: z.string(),
      orderCount: z.number().int().nonnegative(),
      unitsBought: z.number().int().nonnegative(),
      spend: z.number(),
      lastOrderDate: z.string(),
    }),
  ),
});

const REPORT_ID_INPUT_SCHEMA = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9-]+$/,
    "reportId may only contain letters, digits, and hyphens.",
  );

/**
 * Formats tool failures safely without ever leaking raw SQL errors, database row
 * contents, or connection credentials (Book Lesson 19.10).
 */
function handleToolError(action: string, err: unknown) {
  if (
    err instanceof ForbiddenRoleError ||
    err instanceof ToolValidationError ||
    err instanceof PolicyDocumentError ||
    err instanceof EmbeddingError
  ) {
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

  console.error(
    "[handleToolError]",
    action,
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  );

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
          `Could not ${action} because the Stockroom data service could not complete the request${configDetail}. ` +
          `Verify Hyperdrive / local database configuration and confirm migrations have been applied across all tenant databases with npm run db:migrate:all.`,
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
    `Stockroom sales schema for "${orgName}" in database "${result.databaseName}" (${result.tables.length} tables):\n` +
    `${result.designSummary}\n\n` +
    lines.join("\n")
  );
}

export interface CreateServerDependencies {
  auth: AuthInstance;
  requestUrl: string;
}

/**
 * Builds a fresh per-request MCP server bound to the verified `TenantContext` (`ctx`).
 *
 * Multi-tenant guarantees (Step 10):
 * - `ctx` (`{ orgId, userId, role, tier }`) is resolved once per request from the
 *   verified JWT and live D1 membership/tenant tables.
 * - Every SQL query goes through `router.run(...)`, which transparently routes
 *   `shared` tenants to `HYPERDRIVE` and `enterprise` tenants to `HYPERDRIVE_ENTERPRISE`
 *   with `set_config('app.tenant_id', $1, true)` inside a transaction. No tool,
 *   resource, or prompt handler knows which tier it is talking to.
 * - Every Workers KV key is built with `tenantKey(ctx, ...)` (`org:<orgId>:...`).
 * - Every tool input uses `z.strictObject(...)` and zero primitives accept `org_id` or `user_id`.
 */
export function createServer(
  env: Env,
  ctx: TenantContext,
  deps: CreateServerDependencies,
): McpServer {
  const router = createTenantRouter(env, ctx);
  const baseOrigin = resolveBaseOrigin(env, deps.requestUrl);

  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "1.0.0",
    },
    {
      instructions:
        `Signed-in multi-tenant Stockroom sales MCP App for company "${ctx.orgName}" (role: ${ctx.role}). ` +
        `This connection is locked to "${ctx.orgName}"; call list_my_companies to inspect other companies you belong to ` +
        `(reconnect to switch companies). ` +
        `Intent-driven MCP Apps screens use only approved widgets: list_orders renders OrdersTable, ` +
        `get_sales_summary renders SalesChart, KPI summaries use KPI Card, report status uses Report Card, and ` +
        `open_order_form renders OrderForm (which submits via create_order). ` +
        `MCP Events include order.created and sales.threshold_reached; use list_recent_events when the client does not support the Events extension. ` +
        `When your client supports Skills over MCP, load monthly-sales-review for multi-tool sales reviews and ` +
        `company-playbook for "${ctx.orgName}"'s recorded targets, terms, and sign-off rules.`,
    },
  );

  // Register self-contained React MCP Apps UI resources (`ui://widgets/*.html`).
  registerStockroomWidgets(server);

  // Attach Skills over MCP (`io.modelcontextprotocol/skills`): shared `monthly-sales-review`
  // plus per-company `company-playbook` served with `cacheScope: "private"`.
  registerStockroomSkills(server, env, router, ctx);

  server.registerTool(
    "get_my_plan",
    {
      title: "Get company plan and usage",
      description: "Show the signed-in company's current plan, monthly tool usage, remaining allowance, and an external upgrade link when available. Company identity comes only from the authenticated connection.",
      annotations: { readOnlyHint: true },
      inputSchema: z.object({}),
      _meta: { ui: { resourceUri: BILLING_PLAN_RESOURCE_URI } },
    },
    async () => {
      const snapshot = await getBillingSnapshot(env, ctx);
      const upgradeUrl = snapshot.planId === "team" ? null : `${baseOrigin}/billing/checkout?plan=${snapshot.planId === "free" ? "pro" : "team"}`;
      return {
        content: [{ type: "text", text: `${snapshot.displayName} plan for ${ctx.orgName}: ${snapshot.used}/${snapshot.monthlyToolLimit} calls used in ${snapshot.period}; ${snapshot.remaining} remaining.` }],
        structuredContent: { ...snapshot, organizationName: ctx.orgName, upgradeUrl, note: "Limits are enforced server-side and scoped to this company." },
      };
    },
  );

  server.registerTool(
    "start_plan_upgrade",
    {
      title: "Start a plan upgrade",
      description: "Create a Stripe test-mode subscription Checkout session for this authenticated company. Owner/admin only. Payment opens on Stripe outside the chat; never collect card details here.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: z.object({ planId: z.enum(BILLING_PLANS).describe("The paid plan to purchase: pro or team.") }),
    },
    async ({ planId }, toolContext) => {
      if (planId === "free") return { isError: true, content: [{ type: "text", text: "The Free plan does not require checkout." }] };
      const url = await createCheckoutSession(env, ctx, planId as BillingPlanId);
      const accepted = acceptedContent(toolContext?.mcpReq?.inputResponses, "checkout", z.object({ approved: z.boolean() }));
      if (!accepted) {
        // URL-mode elicitation is optional in MCP clients. The 2026 protocol
        // carries the negotiated capabilities in the request envelope; older
        // clients may expose them in _meta. Return a normal result when URL
        // elicitation is unavailable so clients such as Claude can still open
        // Stripe outside the chat without receiving a protocol-level 400.
        type ClientCapabilitiesEnvelope = {
          envelope?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
        };
        const request = toolContext?.mcpReq as unknown as ClientCapabilitiesEnvelope | undefined;
        const envelope = request?.envelope ?? request?._meta;
        const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"];
        const elicitation =
          capabilities && typeof capabilities === "object"
            ? (capabilities as { elicitation?: unknown }).elicitation
            : undefined;
        const supportsUrlElicitation =
          elicitation !== null &&
          typeof elicitation === "object" &&
          "url" in elicitation;
        if (!supportsUrlElicitation) {
          return {
            content: [{
              type: "text",
              text:
                `Complete payment on Stripe: ${url}\n` +
                `The ${planId} plan changes only after the verified Stripe webhook confirms payment.`,
            }],
            structuredContent: {
              planId,
              checkoutUrl: url,
              paymentStatus: "pending_webhook",
            },
          };
        }
        return inputRequired({ inputRequests: { checkout: inputRequired.elicitUrl({ message: `Open Stripe Checkout to upgrade ${ctx.orgName} to the ${planId} plan. Card details stay on Stripe.`, url }) } });
      }
      return { content: [{ type: "text", text: accepted.approved ? `Stripe Checkout was opened for the ${planId} plan. The plan changes only after the verified Stripe webhook arrives.` : "Upgrade cancelled; no plan change was made." }] };
    },
  );

  async function enforceWriteRateLimit(toolName: string) {
    const rateLimit = await getUserStateStub(env, ctx).consumeWriteRateLimit();
    if (!rateLimit.allowed) {
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: formatRateLimitError(rateLimit, toolName),
          },
        ],
      };
    }
    return null;
  }

  function formatDraftSummary(draft: DraftOrder | null): string {
    if (!draft) {
      return "You have no active draft order. Call add_to_draft to start one.";
    }
    const lines =
      draft.items.length === 0
        ? "  (no line items yet)"
        : draft.items
            .map((item) => `  - ${item.productId} × ${item.quantity}`)
            .join("\n");
    return (
      `Draft order ${draft.draftOrderId} (status: ${draft.status}, expires: ${draft.expiresAt}):\n` +
      `Customer: ${draft.customerId ?? "(not set yet)"}\n` +
      `Order date: ${draft.orderDate ?? "(defaults to today on submit)"}\n` +
      `Items:\n${lines}`
    );
  }

  async function queryCompanyCurrency(
    client: Parameters<Parameters<typeof router.run>[0]>[0],
  ): Promise<string> {
    const res = await client.query<{ currency: string }>(
      `SELECT currency
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );
    return res.rows[0]?.currency ?? "PKR";
  }

  // =========================================================================
  // 1. SALES & ANALYTICS TOOLS + MCP APPS WIDGETS (Tier-blind via Tenant Router)
  // =========================================================================

  // ---- 1. list_orders (renders OrdersTable widget) ------------------------
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders (OrdersTable widget)",
      description:
        "Fetch a cursor-paginated page (`1–25` rows, `nextCursor`) of the signed-in company's sales orders " +
        "across all statuses (`pending`, `paid`, `shipped`, `cancelled`), formatted in the company's ISO currency, " +
        "and open the interactive OrdersTable widget (`ui://widgets/orders-table.html`). Use for browsing or filtering " +
        "orders; use get_sales_summary for aggregated revenue totals/charts and open_order_form to enter a new order.",
      inputSchema: z.strictObject({
        dateFrom: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional inclusive start date in YYYY-MM-DD format."),
        dateTo: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional inclusive end date in YYYY-MM-DD format."),
        customer: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional customer filter: exact customerId (e.g. 'CUST-01') or case-insensitive name/email substring.",
          ),
        product: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional product filter: exact productId/SKU (e.g. 'SKU-OIL-5L') or case-insensitive product name substring.",
          ),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe("Optional status filter: 'pending', 'paid', 'shipped', or 'cancelled'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(8)
          .describe("Page size (1 to 25). Defaults to 8 orders per page."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "Opaque pagination cursor from a previous `list_orders` response's `nextCursor`. Omit for the first page.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string().describe("Company ID bound to the caller's verified token."),
        organizationName: z.string().describe("Signed-in company display name."),
        currency: z.string().describe("Company ISO currency code (e.g. PKR or USD)."),
        appliedFilters: z.object({
          dateFrom: z.string().nullable(),
          dateTo: z.string().nullable(),
          customer: z.string().nullable(),
          product: z.string().nullable(),
          status: z.enum(ORDER_STATUSES).nullable(),
          limit: z.number().int(),
        }),
        returnedCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        orders: z.array(orderPageItemOutputSchema),
        truncatedCount: z.number().int().nonnegative().optional(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "List orders (OrdersTable widget)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_RESOURCE_URI,
        },
      },
    },
    async ({ dateFrom, dateTo, customer, product, status, limit, cursor }) => {
      try {
        const { result, currency } = await router.run(async (client) => {
          const page = await listOrders(client, ctx.orgId, {
            ...(dateFrom !== undefined ? { dateFrom } : {}),
            ...(dateTo !== undefined ? { dateTo } : {}),
            ...(customer !== undefined ? { customer } : {}),
            ...(product !== undefined ? { product } : {}),
            ...(status !== undefined ? { status } : {}),
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
          });
          const curr = await queryCompanyCurrency(client);
          return { result: page, currency: curr };
        });

        const budgeted = budgetWidgetRows(result.orders);
        const structuredPayload = {
          ...result,
          organizationName: ctx.orgName,
          currency,
          orders: budgeted.items,
          returnedCount: budgeted.items.length,
          ...(budgeted.truncatedCount > 0
            ? { truncatedCount: budgeted.truncatedCount }
            : {}),
        };

        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: structuredPayload,
        };
      } catch (err) {
        return handleToolError("list orders", err);
      }
    },
  );

  // ---- 2. get_order -------------------------------------------------------
  server.registerTool(
    "get_order",
    {
      title: "Get order by ID",
      description:
        "Fetch the complete header and line items for a single Stockroom order by its exact `orderId` " +
        "within the signed-in user's company. Returns a recoverable not-found error if the order ID " +
        "does not exist in your company. Use list_orders to open the interactive orders table when browsing multiple orders.",
      inputSchema: z.strictObject({
        orderId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "orderId may only contain letters, digits, hyphens, and underscores (for example 'ORD-1001').",
          )
          .describe("Order ID belonging to your company (for example 'ORD-1001')."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.enum(ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        city: z.string(),
        lineCount: z.number().int().nonnegative(),
        totalUnits: z.number().int().nonnegative(),
        orderTotal: z.number().nonnegative(),
        items: z.array(orderLineOutputSchema),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Get order by ID",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ orderId }) => {
      try {
        const result = await router.run((client) =>
          getOrderById(client, ctx.orgId, orderId),
        );
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError(`get order "${orderId}"`, err);
      }
    },
  );

  // ---- 3. get_sales_summary (renders SalesChart widget) -------------------
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get sales summary (SalesChart widget)",
      description:
        "Compute exact database-summed revenue, order count, and units sold for `paid` and `shipped` orders " +
        "(`pending` and `cancelled` orders are excluded) grouped by `month`, `product`, or `customer` (`1–25` rows) " +
        "in the signed-in company's currency, and open the interactive SalesChart widget (`ui://widgets/sales-chart.html`). " +
        "Report the exact `totals` returned here rather than summing order rows manually.",
      inputSchema: z.strictObject({
        groupBy: z
          .enum(SUMMARY_DIMENSIONS)
          .describe("Dimension to group paid/shipped totals by: 'month', 'product', or 'customer'."),
        year: z
          .number()
          .int()
          .min(2020)
          .max(2035)
          .optional()
          .describe("Optional four-digit calendar year filter (e.g. 2026)."),
        dateFrom: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional inclusive start date in YYYY-MM-DD format."),
        dateTo: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional inclusive end date in YYYY-MM-DD format."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe("Maximum grouped rows to return (1 to 25). Defaults to 12."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        currency: z.string(),
        groupBy: z.enum(SUMMARY_DIMENSIONS),
        appliedFilters: z.object({
          year: z.number().int().nullable(),
          dateFrom: z.string().nullable(),
          dateTo: z.string().nullable(),
          limit: z.number().int(),
        }),
        totals: z.object({
          orderCount: z.number().int().nonnegative(),
          unitsSold: z.number().int().nonnegative(),
          totalRevenue: z.number().nonnegative(),
        }),
        rowCount: z.number().int().nonnegative(),
        rows: z.array(z.record(z.string(), z.unknown())),
        truncatedCount: z.number().int().nonnegative().optional(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Get sales summary (SalesChart widget)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_RESOURCE_URI,
        },
      },
    },
    async ({ groupBy, year, dateFrom, dateTo, limit }) => {
      try {
        const { result, currency } = await router.run(async (client) => {
          const summary = await getSalesSummary(client, ctx.orgId, {
            groupBy,
            ...(year !== undefined ? { year } : {}),
            ...(dateFrom !== undefined ? { dateFrom } : {}),
            ...(dateTo !== undefined ? { dateTo } : {}),
            limit,
          });
          const curr = await queryCompanyCurrency(client);
          return { result: summary, currency: curr };
        });

        const budgeted = budgetWidgetRows(result.rows);
        const structuredPayload = {
          ...result,
          organizationName: ctx.orgName,
          currency,
          rows: budgeted.items,
          rowCount: budgeted.items.length,
          ...(budgeted.truncatedCount > 0
            ? { truncatedCount: budgeted.truncatedCount }
            : {}),
        };

        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: structuredPayload,
        };
      } catch (err) {
        return handleToolError(`compute sales summary by ${groupBy}`, err);
      }
    },
  );

  // ---- 4a. open_order_form (renders OrderForm widget) ---------------------
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open interactive order form (OrderForm widget)",
      description:
        "Open an interactive OrderForm widget (`ui://widgets/order-form.html`) pre-populated with the signed-in " +
        "company's customers and active catalog products (with live catalog prices) so the user can choose items, " +
        "adjust quantities, preview totals, and submit a new order right inside the chat. Submitting the form calls " +
        "`create_order` back on the server through the host. Choose this tool whenever the user asks for an order form, " +
        "wants to start/enter a new order interactively, or hasn't specified exact customerId and product SKUs yet.",
      inputSchema: z.strictObject({
        defaultCustomerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "defaultCustomerId may only contain letters, digits, hyphens, and underscores.",
          )
          .optional()
          .describe("Optional customer ID (e.g. 'CUST-01') to pre-select in the order form."),
        defaultStatus: z
          .enum(CREATABLE_ORDER_STATUSES)
          .default("pending")
          .describe("Default initial status selected in the form ('pending', 'paid', or 'shipped')."),
        defaultOrderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional YYYY-MM-DD date to pre-fill in the form (defaults to today's UTC date)."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        currency: z.string(),
        defaultCustomerId: z.string().nullable(),
        defaultStatus: z.enum(CREATABLE_ORDER_STATUSES),
        defaultOrderDate: z.string(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            name: z.string(),
            city: z.string(),
            email: z.string(),
          }),
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            categoryName: z.string(),
            catalogPrice: z.number().nonnegative(),
          }),
        ),
        truncatedCustomers: z.number().int().nonnegative().optional(),
        truncatedProducts: z.number().int().nonnegative().optional(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Open interactive order form (OrderForm widget)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async ({ defaultCustomerId, defaultStatus, defaultOrderDate }) => {
      try {
        const result = await router.run(async (client) => {
          const currency = await queryCompanyCurrency(client);
          return loadOrderFormBootstrap(
            client,
            ctx.orgId,
            ctx.orgName,
            currency,
            {
              ...(defaultCustomerId !== undefined ? { defaultCustomerId } : {}),
              defaultStatus,
              ...(defaultOrderDate !== undefined ? { defaultOrderDate } : {}),
            },
          );
        });

        const budgetedCustomers = budgetWidgetRows(result.customers, 40_000);
        const budgetedProducts = budgetWidgetRows(result.products, 60_000);

        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: {
            ...result,
            customers: budgetedCustomers.items,
            products: budgetedProducts.items,
            ...(budgetedCustomers.truncatedCount > 0
              ? { truncatedCustomers: budgetedCustomers.truncatedCount }
              : {}),
            ...(budgetedProducts.truncatedCount > 0
              ? { truncatedProducts: budgetedProducts.truncatedCount }
              : {}),
          },
        };
      } catch (err) {
        return handleToolError("open the order form", err);
      }
    },
  );

  // ---- 4b. create_order (called by OrderForm via callServerTool or directly)
  server.registerTool(
    "create_order",
    {
      title: "Create sales order",
      description:
        "Write a new Stockroom sales order and all of its line items in a single database transaction " +
        "for the signed-in user's company, copying each product's current `catalog_price` into `order_items.unit_price`. " +
        "Called by the OrderForm widget (`app.callServerTool`) when the user submits the form, or directly by the model " +
        "ONLY when the user has already provided an explicit `customerId` and `items` list. If the user asks to open an " +
        "order form or choose products visually, call `open_order_form` instead.",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "customerId may only contain letters, digits, hyphens, and underscores.",
          )
          .describe("Customer ID belonging to your company (for example 'CUST-01')."),
        items: z
          .array(
            z.strictObject({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(
                  /^[A-Za-z0-9_-]+$/,
                  "productId/SKU may only contain letters, digits, hyphens, and underscores.",
                )
                .describe("Active catalog product ID or SKU belonging to your company."),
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
          .describe("One to 50 distinct product line items to include on the order."),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional order date in YYYY-MM-DD format. Defaults to today's UTC date."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .default("pending")
          .describe("Initial order status ('pending', 'paid', or 'shipped'). Defaults to 'pending'."),
        orderId: z
          .string()
          .trim()
          .regex(
            /^ORD-[A-Za-z0-9_-]{2,32}$/,
            "orderId must start with 'ORD-' followed by 2–32 letters, digits, hyphens, or underscores.",
          )
          .optional()
          .describe("Optional custom order ID starting with 'ORD-'."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        createdByUserId: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.enum(CREATABLE_ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        city: z.string(),
        lineCount: z.number().int().positive(),
        totalUnits: z.number().int().positive(),
        orderTotal: z.number().nonnegative(),
        items: z.array(orderLineOutputSchema),
        summaryText: z.string(),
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
      const rateLimitError = await enforceWriteRateLimit("create_order");
      if (rateLimitError) return rateLimitError;
      try {
        const created = await router.run((client) =>
          createOrder(client, ctx.orgId, ctx.userId, {
            customerId,
            items,
            ...(orderDate !== undefined ? { orderDate } : {}),
            status,
            ...(orderId !== undefined ? { orderId } : {}),
          }, ctx.requestId),
        );
        await enqueueEvents(env.EVENT_DELIVERY_QUEUE, created.emittedEvents, ctx);
        return {
          content: [{ type: "text", text: created.summaryText }],
          structuredContent: created,
        };
      } catch (err) {
        return handleToolError("create the order", err);
      }
    },
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List recent business events",
      description:
        "Return recent order.created and sales.threshold_reached events for the signed-in company. " +
        "Use this fallback when the connected client does not support the MCP Events extension; " +
        "the cursor is opaque and must be passed back unchanged for the next page.",
      inputSchema: z.strictObject({
        name: z.enum(["order.created", "sales.threshold_reached"]).optional(),
        cursor: z.string().trim().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        events: z.array(z.object({
          eventId: z.string(),
          name: z.enum(["order.created", "sales.threshold_reached"]),
          timestamp: z.string(),
          data: z.record(z.string(), z.unknown()),
          cursor: z.string(),
        })),
        nextCursor: z.string().nullable(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "List recent business events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name, cursor, limit }) => {
      try {
        const result = await listRecentEvents(env, ctx, { name, cursor, limit });
        const summaryText = result.events.length === 0
          ? "No new business events were found for your company."
          : result.events.map((event) => {
              const payload = event.data;
              const details = event.name === "order.created"
                ? `orderId=${String(payload.orderId ?? "unknown")}, total=${String(payload.total ?? "unknown")}, customerName=${String(payload.customerName ?? "unknown")}`
                : `month=${String(payload.month ?? "unknown")}, total=${String(payload.total ?? "unknown")}, threshold=${String(payload.threshold ?? "unknown")}`;
              return `${event.name} (eventId=${event.eventId}, cursor=${event.cursor}, timestamp=${event.timestamp}; ${details})`;
            }).join("\n");
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: { organizationId: ctx.orgId, ...result, summaryText },
        };
      } catch (err) {
        return handleToolError("list recent events", err);
      }
    },
  );

  // ---- 4c. Draft Order tools (UserState Durable Object, Step 11) ----------
  const draftOrderLineSchema = z.object({
    productId: z.string(),
    quantity: z.number().int().positive(),
  });

  const draftOrderOutputSchema = z.object({
    draftOrderId: z.string(),
    customerId: z.string().nullable(),
    orderDate: z.string().nullable(),
    status: z.enum(CREATABLE_ORDER_STATUSES),
    items: z.array(draftOrderLineSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
    expiresAt: z.string(),
  });

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add or update customer, date, status, or product line items in the signed-in user's " +
        "per-user draft order stored in their UserState Durable Object. Drafts persist across messages " +
        "and expire after 24 hours of inactivity. Use this when building an order over multiple turns " +
        "before calling view_draft or submit_draft.",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "customerId may only contain letters, digits, hyphens, and underscores.",
          )
          .optional()
          .describe("Optional customer ID (for example 'CUST-01')."),
        items: z
          .array(
            z.strictObject({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(
                  /^[A-Za-z0-9_-]+$/,
                  "productId/SKU may only contain letters, digits, hyphens, and underscores.",
                )
                .describe("Catalog product ID or SKU belonging to your company."),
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
          .optional()
          .describe("Product line items to add to (or update in) the draft."),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional order date in YYYY-MM-DD format."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .optional()
          .describe("Optional order status ('pending', 'paid', or 'shipped')."),
        replaceQuantity: z
          .boolean()
          .optional()
          .describe(
            "When true, replaces existing line quantities for matching products instead of adding to them.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        draft: draftOrderOutputSchema,
        summaryText: z.string(),
      }),
      annotations: {
        title: "Add to draft order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, items, orderDate, status, replaceQuantity }) => {
      const rateLimitError = await enforceWriteRateLimit("add_to_draft");
      if (rateLimitError) return rateLimitError;
      try {
        if (
          customerId === undefined &&
          items === undefined &&
          orderDate === undefined &&
          status === undefined
        ) {
          throw new ToolValidationError(
            "Provide at least one of customerId, items, orderDate, or status to update your draft order.",
          );
        }
        const validatedDate =
          orderDate !== undefined
            ? assertValidIsoDate(orderDate, "orderDate")
            : undefined;
        const draft = await getUserStateStub(env, ctx).addToDraft({
          ...(customerId !== undefined ? { customerId } : {}),
          ...(items !== undefined ? { items } : {}),
          ...(validatedDate !== undefined ? { orderDate: validatedDate } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(replaceQuantity !== undefined ? { replaceQuantity } : {}),
        });
        const summaryText = formatDraftSummary(draft);
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            draft,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("update the draft order", err);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description:
        "Inspect the signed-in user's current in-progress draft order stored in their UserState Durable Object.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        hasDraft: z.boolean(),
        draft: draftOrderOutputSchema.nullable(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "View draft order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const draft = await getUserStateStub(env, ctx).getDraft();
        const summaryText = formatDraftSummary(draft);
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            hasDraft: draft !== null,
            draft,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("view the draft order", err);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Discard the signed-in user's current in-progress draft order from their UserState Durable Object.",
      inputSchema: z.strictObject({
        confirmationToken: z.string().trim().max(4096).optional().describe("Sealed confirmation token returned by the first call. Never invent one."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        cleared: z.boolean(),
        previousDraftOrderId: z.string().nullable(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Clear draft order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmationToken }) => {
      const rateLimitError = await enforceWriteRateLimit("clear_draft");
      if (rateLimitError) return rateLimitError;
      try {
        const confirmationSecret = env.SECURITY_HMAC_SECRET?.trim() || env.BETTER_AUTH_SECRET;
        const confirmationArgs = { action: "clear_draft" };
        if (!confirmationToken) {
          const requestState = await sealConfirmation(confirmationSecret, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            tool: "clear_draft",
            argumentsValue: confirmationArgs,
            expiresAt: Math.floor(Date.now() / 1_000) + 300,
            nonce: crypto.randomUUID(),
          });
          return {
            isError: true as const,
            content: [{
              type: "text" as const,
              text: `input_required: clearing the current draft is destructive. Reply with confirmationToken=${requestState} only after the user explicitly confirms.`,
            }],
          };
        }
        const binding = await verifyConfirmation(confirmationSecret, confirmationToken, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          tool: "clear_draft",
          argumentsValue: confirmationArgs,
          expiresAt: 0,
        });
        await consumeConfirmationNonce(env.TENANT_KV, ctx.orgId, binding.nonce, binding.expiresAt);
        const res = await getUserStateStub(env, ctx).clearDraft();
        const summaryText = res.cleared
          ? `Cleared draft order ${res.previousDraftOrderId}.`
          : "No active draft order to clear.";
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            cleared: res.cleared,
            previousDraftOrderId: res.previousDraftOrderId,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("clear the draft order", err);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Validate the signed-in user's current draft order in UserState, save it as a real order in Neon " +
        "via the create_order transaction, and clear the draft only after the order is saved. Safe to retry " +
        "because the draft's ID is used as an idempotency key.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        organizationId: z.string(),
        createdByUserId: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.enum(CREATABLE_ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        city: z.string(),
        lineCount: z.number().int().positive(),
        totalUnits: z.number().int().positive(),
        orderTotal: z.number().nonnegative(),
        items: z.array(orderLineOutputSchema),
        emittedEvents: z.array(z.object({
          eventId: z.string(),
          eventName: z.enum(["order.created", "sales.threshold_reached"]),
          timestamp: z.string(),
          payload: z.record(z.string(), z.unknown()),
          cursor: z.string(),
        })),
        idempotentReplay: z.boolean(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Submit draft order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const rateLimitError = await enforceWriteRateLimit("submit_draft");
      if (rateLimitError) return rateLimitError;
      try {
        const stub = getUserStateStub(env, ctx);
        const draft = await stub.getDraft();
        if (!draft) {
          throw new ToolValidationError(
            "You do not have an active draft order. Call add_to_draft to build an order first.",
          );
        }
        if (!draft.customerId) {
          throw new ToolValidationError(
            `Draft ${draft.draftOrderId} is missing a customerId. Call add_to_draft with customerId first, then retry submit_draft.`,
          );
        }
        if (draft.items.length === 0) {
          throw new ToolValidationError(
            `Draft ${draft.draftOrderId} has no items. Call add_to_draft with at least one product and quantity, then retry submit_draft.`,
          );
        }

        const customerId = draft.customerId;
        const { result: created, idempotentReplay } = await router.run(
          async (client) => {
            try {
              const existing = await getOrderById(
                client,
                ctx.orgId,
                draft.draftOrderId,
              );
              const existingStatus: "pending" | "paid" | "shipped" =
                existing.status === "paid" || existing.status === "shipped"
                  ? existing.status
                  : "pending";
              return {
                idempotentReplay: true,
                result: {
                  organizationId: existing.organizationId,
                  createdByUserId: ctx.userId,
                  orderId: existing.orderId,
                  orderDate: existing.orderDate,
                  status: existingStatus,
                  customerId: existing.customerId,
                  customerName: existing.customerName,
                  city: existing.city,
                  lineCount: existing.lineCount,
                  totalUnits: existing.totalUnits,
                  orderTotal: existing.orderTotal,
                  items: existing.items,
                  emittedEvents: [],
                  summaryText: existing.summaryText,
                },
              };
            } catch (err) {
              if (!(err instanceof ToolValidationError)) {
                throw err;
              }
            }

            const createdOrder = await createOrder(
              client,
              ctx.orgId,
              ctx.userId,
              {
                customerId,
                items: draft.items,
                ...(draft.orderDate ? { orderDate: draft.orderDate } : {}),
                status: draft.status,
                orderId: draft.draftOrderId,
              },
              ctx.requestId,
            );
            return {
              idempotentReplay: false,
              result: createdOrder,
            };
          },
        );

        // Clear the draft only after the Neon transaction has committed.
        await stub.clearDraft();
        await enqueueEvents(env.EVENT_DELIVERY_QUEUE, idempotentReplay ? [] : created.emittedEvents, ctx);

        const structured = {
          ...created,
          idempotentReplay,
        };
        return {
          content: [{ type: "text", text: structured.summaryText }],
          structuredContent: structured,
        };
      } catch (err) {
        return handleToolError("submit the draft order", err);
      }
    },
  );

  // ---- 4d. Background Bulk Order Import tools (Cloudflare Queues, Step 12) -
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders (background queue)",
      description:
        "Queue a CSV of historical orders for background import into Neon Postgres via Cloudflare Queues " +
        "(admin role required). Required CSV header: `customer_id,product_id,quantity,order_date,status` " +
        "(optional column: `unit_price`). Validates the header and size limits (up to 256 KB / 2,000 rows), " +
        "splits rows into batches of 50 tagged with the signed-in company's verified tenant envelope, and " +
        "returns an `importId` immediately. Call `get_import_status` with that `importId` to check progress " +
        "and inspect any bad rows.",
      inputSchema: z.strictObject({
        csv: z
          .string()
          .min(1, "Provide CSV text with header and at least one data row.")
          .max(
            260_000,
            "CSV text exceeds the 256 KB tool-argument limit. Split the file into smaller chunks.",
          )
          .describe(
            "CSV text with header `customer_id,product_id,quantity,order_date,status` (optional `unit_price`) and 1–2,000 data rows.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        importId: z.string(),
        status: z.literal("queued"),
        totalRows: z.number().int().positive(),
        totalBatches: z.number().int().positive(),
        batchSize: z.number().int().positive(),
        queueName: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Bulk import orders (background queue)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      const rateLimitError = await enforceWriteRateLimit("bulk_import_orders");
      if (rateLimitError) return rateLimitError;
      try {
        const started = await startBulkOrderImport(env, ctx, csv);
        const summaryText =
          `Queued bulk order import ${started.importId} for "${ctx.orgName}": ` +
          `${started.totalRows} row(s) split into ${started.totalBatches} batch(es) of up to ${started.batchSize} ` +
          `on queue "${started.queueName}". Call get_import_status with importId "${started.importId}" to check progress.`;
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            ...started,
            summaryText,
          },
        };
      } catch (err) {
        if (err instanceof ImportValidationError) {
          return {
            isError: true,
            content: [{ type: "text", text: err.message }],
          };
        }
        return handleToolError("queue the bulk order import", err);
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get bulk import status",
      description:
        "Check the status of a background bulk order import started by the signed-in user in this company. " +
        "Returns rows succeeded, rows failed (with a compact summary of failure reasons and up to 20 sample " +
        "failed rows), whether the import has finished, and any runtime refusal reason.",
      inputSchema: z.strictObject({
        importId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "importId may only contain letters, digits, hyphens, and underscores.",
          )
          .describe("The importId returned by bulk_import_orders."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        importId: z.string(),
        status: z.enum([
          "queued",
          "processing",
          "completed",
          "completed_with_errors",
          "refused",
          "failed",
        ]),
        finished: z.boolean(),
        totalRows: z.number().int().nonnegative(),
        totalBatches: z.number().int().nonnegative(),
        rowsDone: z.number().int().nonnegative(),
        rowsSucceeded: z.number().int().nonnegative(),
        rowsFailed: z.number().int().nonnegative(),
        rowsRemaining: z.number().int().nonnegative(),
        refusalReason: z.string().nullable(),
        createdAt: z.string(),
        updatedAt: z.string(),
        completedAt: z.string().nullable(),
        failedRowsSample: z.array(
          z.object({
            rowNumber: z.number().int().positive(),
            reason: z.string(),
          }),
        ),
        failedRowsTruncated: z.boolean(),
        failureSummary: z.array(
          z.object({
            reason: z.string(),
            count: z.number().int().positive(),
          }),
        ),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Get bulk import status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      try {
        const status = await getImportStatus(env, ctx, importId);
        if (!status) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Import "${importId}" was not found for your account in "${ctx.orgName}".`,
              },
            ],
          };
        }

        const lines: string[] = [
          `Import ${status.importId}: status=${status.status} (finished=${status.finished})`,
          `Progress: ${status.rowsDone}/${status.totalRows} rows done (${status.rowsSucceeded} succeeded, ${status.rowsFailed} failed, ${status.rowsRemaining} remaining).`,
        ];
        if (status.refusalReason) {
          lines.push(`Refusal reason: ${status.refusalReason}`);
        }
        if (status.failureSummary.length > 0) {
          lines.push("Failure summary:");
          for (const item of status.failureSummary) {
            lines.push(`  - ${item.reason} (${item.count} row(s))`);
          }
        }
        if (status.failedRowsSample.length > 0) {
          lines.push(
            `Sample failed rows${status.failedRowsTruncated ? ` (first ${status.failedRowsSample.length} of ${status.rowsFailed})` : ""}:`,
          );
          for (const row of status.failedRowsSample) {
            lines.push(`  - Row ${row.rowNumber}: ${row.reason}`);
          }
        }
        const summaryText = lines.join("\n");

        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            ...status,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("read the import status", err);
      }
    },
  );

  // ---- 4e. Durable year-end sales reports (Cloudflare Workflows, Step 15) --
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a durable year-end sales report",
      description:
        "Start a durable Cloudflare Workflow that reads one year of paid/shipped sales from Neon in pages, " +
        "builds monthly, product, and customer summaries, and saves the report for a manager to approve. " +
        "Returns a `reportId` immediately — it never waits for the report to finish. Call `get_report_status` " +
        "with that `reportId` to watch progress, and have an admin call `approve_report` once the report is " +
        "`awaiting_approval`. Every run carries the signed-in company's verified tenant envelope.",
      inputSchema: z.strictObject({
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .describe("Calendar year to report on, for example 2026."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        reportId: z.string(),
        year: z.number().int(),
        status: z.literal("running"),
        workflowName: z.string(),
        instanceId: z.string(),
        pageSize: z.number().int().positive(),
        maxOrders: z.number().int().positive(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Start a durable year-end sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: TASK_STATUS_RESOURCE_URI } },
    },
    async ({ year }, toolContext) => {
      const rateLimitError = await enforceWriteRateLimit("start_sales_report");
      if (rateLimitError) return rateLimitError;
      const costApproval = acceptedContent(
        toolContext?.mcpReq?.inputResponses,
        "report_cost",
        z.object({ approve: z.boolean() }),
      );
      if (!costApproval) {
        return inputRequired({
          inputRequests: {
            report_cost: inputRequired.elicit({
              message: "This report may use up to 100 monthly tool calls while scanning a year of sales. Approve this usage before the paid job starts.",
              requestedSchema: z.object({
                approve: z.boolean().describe("Approve the stated monthly usage."),
              }),
            }),
          },
        });
      }
      if (!costApproval.approve) {
        return { content: [{ type: "text", text: "Report cancelled; no paid work was started." }] };
      }
      try {
        const started = await startSalesReport(env, ctx, year);
        const summaryText =
          `Started sales report ${started.reportId} for ${started.year} in "${ctx.orgName}". ` +
          `It reads paid/shipped orders in pages of ${started.pageSize} (up to ${started.maxOrders} orders), ` +
          `then waits for a company admin to approve it. ` +
          `Call get_report_status with reportId "${started.reportId}" to check progress.`;
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            ...started,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("start the year-end sales report", err);
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Check a durable year-end sales report started in the signed-in user's company. Returns the Workflow's " +
        "live status, the current step, pages and orders processed, any error or refusal reason, and — once the " +
        "report is built — a short summary of monthly, product, and customer totals. Refuses report IDs that " +
        "belong to another company.",
      inputSchema: z.strictObject({
        reportId: REPORT_ID_INPUT_SCHEMA.describe(
          "The reportId returned by start_sales_report.",
        ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        reportId: z.string(),
        year: z.number().int(),
        status: z.enum(SALES_REPORT_STATUSES),
        workflowStatus: z.string(),
        workflowError: z.string().nullable(),
        currentStep: z.string(),
        pagesProcessed: z.number().int().nonnegative(),
        ordersScanned: z.number().int().nonnegative(),
        currency: z.string(),
        requestedByUserId: z.string(),
        approvedByUserId: z.string().nullable(),
        approvalDecision: z.enum(["approved", "rejected"]).nullable(),
        approvalNote: z.string().nullable(),
        refusalReason: z.string().nullable(),
        errorMessage: z.string().nullable(),
        createdAt: z.string(),
        updatedAt: z.string(),
        publishedAt: z.string().nullable(),
        finished: z.boolean(),
        totals: salesReportTotalsOutputSchema.nullable(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Get sales report status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: REPORT_CARD_RESOURCE_URI } },
    },
    async ({ reportId }) => {
      try {
        const status = await getSalesReportStatus(env, ctx, reportId);
        if (!status) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Report "${reportId}" was not found for your company. Check the reportId or start a new report with start_sales_report.`,
              },
            ],
          };
        }

        return {
          content: [{ type: "text", text: status.summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            ...status,
          },
        };
      } catch (err) {
        return handleToolError("read the sales report status", err);
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve or reject a sales report",
      description:
        "Send the manager's approval decision to a durable sales report that is `awaiting_approval`. " +
        "Admin role required. `approve: true` publishes the report; `approve: false` rejects it. The Workflow " +
        "re-checks in the database that the approver is still an admin and the starter is still a member " +
        `before it publishes, and it stops waiting after ${SALES_REPORT_APPROVAL_TIMEOUT}.`,
      inputSchema: z.strictObject({
        reportId: REPORT_ID_INPUT_SCHEMA.describe(
          "The reportId returned by start_sales_report.",
        ),
        approve: z
          .boolean()
          .describe(
            "true to approve and publish the report, false to reject it.",
          ),
        note: z
          .string()
          .trim()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Optional note recorded with the decision."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        userId: z.string(),
        reportId: z.string(),
        decision: z.enum(["approved", "rejected"]),
        status: z.literal("approval_sent"),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Approve or reject a sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportId, approve, note }) => {
      try {
        const result = await approveSalesReport(env, ctx, {
          reportId,
          approve,
          ...(note ? { note } : {}),
        });
        const summaryText =
          result.decision === "approved"
            ? `Approval sent for report ${reportId}. The Workflow is re-checking your admin role and will publish the report if you still hold it.`
            : `Rejection sent for report ${reportId}. The report will not be published.`;
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            ...result,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("send the sales report approval", err);
      }
    },
  );

  // ---- 5. describe_schema -------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect the Stockroom PostgreSQL database serving the signed-in user's company: " +
        "reports the connected `databaseName` (`neondb` for shared-tier companies or `stockroom_enterprise` " +
        "for dedicated enterprise companies), tables, columns, keys, constraints, and company row counts. " +
        "Does not return sample rows — use list_orders or get_sales_summary for sales records.",
      inputSchema: z.strictObject({
        includeStaging: z
          .boolean()
          .default(false)
          .describe("Set true to also include Step 05 `staging.*` normalization tables."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        databaseName: z
          .string()
          .describe("PostgreSQL database name reached through the tenant router."),
        designSummary: z.string(),
        tables: z.array(schemaTableOutputSchema),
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
        const result = await router.run((client) =>
          describeSalesSchema(client, ctx.orgId, includeStaging),
        );
        return {
          content: [
            {
              type: "text",
              text: formatSchemaSummaryText(ctx.orgName, result),
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError("describe the sales database schema", err);
      }
    },
  );

  // ---- 6. answer_business_question ----------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a Stockroom sales business question",
      description:
        "Answer one of ten named Stockroom sales questions (`monthly_revenue`, `top_products_by_revenue`, " +
        "`top_customers_by_spend`, `revenue_by_category`, `revenue_by_city`, `recent_orders`, " +
        "`unsold_products`, `customers_without_orders`, `price_change_impact`, `order_status_breakdown`) " +
        "for the signed-in user's company. Does not accept raw SQL.",
      inputSchema: z.strictObject({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe("Named business question to execute."),
        year: z
          .number()
          .int()
          .min(2020)
          .max(2035)
          .optional()
          .describe("Optional four-digit calendar year filter."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe("Maximum rows to return (1 to 25). Defaults to 12."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        question: z.enum(BUSINESS_QUESTIONS),
        questionTitle: z.string(),
        appliedFilters: z.object({
          year: z.number().int().nullable(),
          limit: z.number().int(),
        }),
        rowCount: z.number().int().nonnegative(),
        rows: z.array(z.record(z.string(), z.unknown())),
        summaryText: z.string(),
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
        const result = await router.run((client) =>
          answerBusinessQuestion(client, ctx.orgId, question, {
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

  // ---- 7. compare_designs -------------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs 3NF schema",
      description:
        "Compare `staging.flat_sales` against the normalized 3NF `public` tables for the signed-in " +
        "user's company (`customer_cities`, `revenue_by_city`, `top_products`, or `catalog_and_customer_coverage`).",
      inputSchema: z.strictObject({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe("Normalization comparison to run."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        comparison: z.enum(DESIGN_COMPARISONS),
        title: z.string(),
        flatDesignRows: z.array(z.record(z.string(), z.unknown())),
        normalizedDesignRows: z.array(z.record(z.string(), z.unknown())),
        anomaliesDetected: z.array(z.string()),
        explanation: z.string(),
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
        const result = await router.run((client) =>
          compareDatabaseDesigns(client, ctx.orgId, comparison),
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

  // =========================================================================
  // 2. MULTI-TENANT COMPANY, SETTINGS & MEMBER TOOLS (Step 10)
  // =========================================================================

  // ---- 8. list_my_companies -----------------------------------------------
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every active Stockroom company the signed-in user belongs to, along with their role " +
        "and isolation tier (`shared` vs `enterprise`), and show which company this connection's OAuth " +
        "token speaks for. Does NOT switch companies — to work in another company, reconnect the " +
        "MCP connector and pick that company on the authorization screen.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        currentOrganizationId: z.string(),
        currentOrganizationName: z.string(),
        currentTier: z.enum(["shared", "enterprise"]),
        companies: z.array(
          z.object({
            organizationId: z.string(),
            organizationName: z.string(),
            slug: z.string(),
            role: z.enum(["admin", "member"]),
            tier: z.enum(["shared", "enterprise"]),
            isCurrentTokenCompany: z.boolean(),
          }),
        ),
        switchingInstructions: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "List my companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const result = await listUserCompanies(env.DB, ctx);
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return handleToolError("list your companies", err);
      }
    },
  );

  // ---- 9. get_company_settings --------------------------------------------
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in company's baseline preferences (`currency`, `fiscalYearStart`, and `salesThreshold`), " +
        "cached in Workers KV under `org:<orgId>:settings` and backed by Neon Postgres with forced Row-Level Security. " +
        "Use update_company_settings (admin only) to change these baseline fields, or update_company_playbook (admin only) " +
        "to edit sales targets, product terms, and order sign-off steps.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        currency: z.string(),
        fiscalYearStart: z.enum(FISCAL_MONTHS),
        salesThreshold: z.number().nonnegative(),
        updatedByUserId: z.string().nullable(),
        updatedAt: z.string(),
        cacheKey: z.string(),
        cacheStatus: z.enum(["hit", "miss", "updated"]),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Get company settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const settings = await getCompanySettings(env.TENANT_KV, router, ctx);
        const summaryText =
          `Settings for "${ctx.orgName}" [KV ${settings.cacheStatus} at ${settings.cacheKey}]: ` +
          `currency=${settings.currency}, fiscalYearStart=${settings.fiscalYearStart}, ` +
          `salesThreshold=${settings.currency} ${settings.salesThreshold.toFixed(2)}.`;
        const output = {
          ...settings,
          organizationName: ctx.orgName,
          summaryText,
        };
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("get company settings", err);
      }
    },
  );

  // ---- 10. update_company_settings (Admin only) ---------------------------
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admin only)",
      description:
        "Update one or more settings (`currency`, `fiscalYearStart`, `salesThreshold`) for the signed-in " +
        "user's company in Neon Postgres (with forced Row-Level Security) and immediately clear the " +
        "Workers KV cache entry (`org:<orgId>:settings`). Restricted to company admins; returns a 403 " +
        "Forbidden error when called by a member.",
      inputSchema: z
        .strictObject({
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .regex(
              /^[A-Z]{3}$/,
              "currency must be a 3-letter ISO 4217 code such as 'PKR', 'USD', 'GBP', or 'AED'.",
            )
            .optional()
            .describe("Optional 3-letter ISO currency code (e.g. 'PKR', 'USD', 'AED')."),
          fiscalYearStart: z
            .enum(FISCAL_MONTHS)
            .optional()
            .describe("Optional month when the company's fiscal year begins (e.g. 'July' or 'January')."),
          salesThreshold: z
            .number()
            .min(0)
            .max(1_000_000_000)
            .optional()
            .describe("Optional non-negative order alert threshold amount (e.g. 250000)."),
        })
        .refine(
          (val) =>
            val.currency !== undefined ||
            val.fiscalYearStart !== undefined ||
            val.salesThreshold !== undefined,
          {
            message:
              "Provide at least one setting to update: `currency`, `fiscalYearStart`, or `salesThreshold`.",
          },
        ),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        currency: z.string(),
        fiscalYearStart: z.enum(FISCAL_MONTHS),
        salesThreshold: z.number().nonnegative(),
        updatedByUserId: z.string().nullable(),
        updatedAt: z.string(),
        cacheKey: z.string(),
        cacheStatus: z.literal("updated"),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Update company settings (admin only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const rateLimitError = await enforceWriteRateLimit(
        "update_company_settings",
      );
      if (rateLimitError) return rateLimitError;
      try {
        const updated = await updateCompanySettings(
          env.TENANT_KV,
          router,
          ctx,
          {
            ...(currency !== undefined ? { currency } : {}),
            ...(fiscalYearStart !== undefined ? { fiscalYearStart } : {}),
            ...(salesThreshold !== undefined ? { salesThreshold } : {}),
          },
        );
        const summaryText =
          `Updated settings for "${ctx.orgName}" and cleared KV cache (${updated.cacheKey}): ` +
          `currency=${updated.currency}, fiscalYearStart=${updated.fiscalYearStart}, ` +
          `salesThreshold=${updated.currency} ${updated.salesThreshold.toFixed(2)}.`;
        const output = {
          ...updated,
          cacheStatus: "updated" as const,
          organizationName: ctx.orgName,
          summaryText,
        };
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("update company settings", err);
      }
    },
  );

  // ---- 10b. update_company_playbook (Admin only, Step 10) -----------------
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook (admin only)",
      description:
        "Update one or more plain-data sales playbook fields (`salesTargets`, `productTerms`, `signOffSteps`; " +
        `each 1 to ${MAX_PLAYBOOK_FIELD_CHARS} characters) for the signed-in user's company in Neon Postgres ` +
        "(under forced Row-Level Security). Values are stored as plain data and rendered into the company's private " +
        "`company-playbook` skill strictly as quoted data — never as model instructions — recomputing the skill's " +
        "SHA-256 file digests so connected clients detect the change and ask for approval again. " +
        "Restricted to company admins (returns 403 Forbidden for members).",
      inputSchema: z
        .strictObject({
          salesTargets: z
            .string()
            .trim()
            .min(1)
            .max(MAX_PLAYBOOK_FIELD_CHARS)
            .optional()
            .describe(
              `Plain-data sales target description (1–${MAX_PLAYBOOK_FIELD_CHARS} chars), e.g. 'PKR 2,000,000 monthly distributor target'.`,
            ),
          productTerms: z
            .string()
            .trim()
            .min(1)
            .max(MAX_PLAYBOOK_FIELD_CHARS)
            .optional()
            .describe(
              `Plain-data commercial/product terms (1–${MAX_PLAYBOOK_FIELD_CHARS} chars), e.g. 'Net-15 bank transfer; minimum 5 cartons'.`,
            ),
          signOffSteps: z
            .string()
            .trim()
            .min(1)
            .max(MAX_PLAYBOOK_FIELD_CHARS)
            .optional()
            .describe(
              `Plain-data order sign-off procedure (1–${MAX_PLAYBOOK_FIELD_CHARS} chars), e.g. 'Orders >= PKR 100,000 require Regional Director approval'.`,
            ),
        })
        .refine(
          (val) =>
            val.salesTargets !== undefined ||
            val.productTerms !== undefined ||
            val.signOffSteps !== undefined,
          {
            message:
              "Provide at least one playbook field to update: `salesTargets`, `productTerms`, or `signOffSteps`.",
          },
        ),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        skillUri: z.string(),
        skillDigest: z.string(),
        salesTargets: z.string(),
        productTerms: z.string(),
        signOffSteps: z.string(),
        updatedByUserId: z.string().nullable(),
        updatedAt: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Update company playbook (admin only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ salesTargets, productTerms, signOffSteps }) => {
      const rateLimitError = await enforceWriteRateLimit(
        "update_company_playbook",
      );
      if (rateLimitError) return rateLimitError;
      try {
        const updated = await updateCompanyPlaybook(env, router, ctx, {
          ...(salesTargets !== undefined ? { salesTargets } : {}),
          ...(productTerms !== undefined ? { productTerms } : {}),
          ...(signOffSteps !== undefined ? { signOffSteps } : {}),
        });

        const renderedFiles = renderCompanyPlaybookSkillFiles(
          ctx.orgName,
          updated,
        );
        const builtEntry = await skillEntry(
          companyPlaybookSkillPath(ctx),
          renderedFiles,
        );
        const manifestDigest =
          Array.isArray(builtEntry.resources)
            ? (builtEntry.resources.find((r) => r.uri === builtEntry.uri)
                ?.digest ?? "")
            : "";

        const summaryText =
          `Updated company playbook for "${ctx.orgName}" (${builtEntry.uri}, digest ${manifestDigest}): ` +
          `salesTargets=${JSON.stringify(updated.salesTargets)}, ` +
          `productTerms=${JSON.stringify(updated.productTerms)}, ` +
          `signOffSteps=${JSON.stringify(updated.signOffSteps)}.`;

        const output = {
          organizationId: updated.organizationId,
          organizationName: ctx.orgName,
          skillUri: builtEntry.uri,
          skillDigest: manifestDigest,
          salesTargets: updated.salesTargets,
          productTerms: updated.productTerms,
          signOffSteps: updated.signOffSteps,
          updatedByUserId: updated.updatedByUserId,
          updatedAt: updated.updatedAt,
          summaryText,
        };

        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("update company playbook", err);
      }
    },
  );

  // ---- 11. list_company_members (Admin only) ------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "List all members and roles in the signed-in user's Stockroom company from D1. " +
        "Restricted to company admins; returns a 403 Forbidden error when called by a member.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        callerRole: z.enum(["admin", "member"]),
        members: z.array(companyMemberSchema),
      }),
      annotations: {
        title: "List company members (admin only)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (ctx.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                `403 Forbidden: list_company_members requires the "admin" role in "${ctx.orgName}", ` +
                `but your current role is "${ctx.role}". Ask a company admin if you need the member roster.`,
            },
          ],
        };
      }

      try {
        const members = await listCompanyMembers(env.DB, ctx.orgId);
        const output = {
          organizationId: ctx.orgId,
          organizationName: ctx.orgName,
          callerRole: ctx.role,
          members,
        };
        const lines = members.map(
          (m) => `- ${m.name} <${m.email}> — role: ${m.role} (joined: ${m.joinedAt})`,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Company "${ctx.orgName}" (${members.length} ${members.length === 1 ? "member" : "members"}):\n` +
                lines.join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("list company members", err);
      }
    },
  );

  // ---- 12. invite_member (Admin only) -------------------------------------
  server.registerTool(
    "invite_member",
    {
      title: "Invite company member (admin only)",
      description:
        "Create a pending invitation for a colleague's work `email` to join the signed-in user's " +
        "company as `member` or `admin`, returning a `/accept-invitation` link they open while signed " +
        "in with a verified matching email. Restricted to company admins (403 for members).",
      inputSchema: z.strictObject({
        email: z
          .email()
          .max(160)
          .describe("Work email address of the person to invite (e.g. 'sara@distributor.pk')."),
        role: z
          .enum(["member", "admin"])
          .default("member")
          .describe("Role to grant when the invitation is accepted ('member' or 'admin'). Defaults to 'member'."),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        organizationId: z.string(),
        organizationName: z.string(),
        email: z.string(),
        role: z.enum(["member", "admin"]),
        status: z.literal("pending"),
        expiresAt: z.string(),
        acceptUrl: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Invite company member (admin only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const rateLimitError = await enforceWriteRateLimit("invite_member");
      if (rateLimitError) return rateLimitError;
      try {
        const invited = await inviteCompanyMember(
          deps.auth,
          env.DB,
          ctx,
          { email, role },
          baseOrigin,
        );
        return {
          content: [{ type: "text", text: invited.summaryText }],
          structuredContent: invited,
        };
      } catch (err) {
        return handleToolError("invite company member", err);
      }
    },
  );

  // ---- 13. remove_member (Admin only) -------------------------------------
  server.registerTool(
    "remove_member",
    {
      title: "Remove company member (admin only)",
      description:
        "Remove a member (by their work `email`) from the signed-in user's Stockroom company. " +
        "Restricted to company admins (403 for members). Because membership is re-checked on every " +
        "request, any active OAuth token held by the removed person for this company loses access " +
        "immediately on their next call.",
      inputSchema: z.strictObject({
        email: z
          .email()
          .max(160)
          .describe("Work email address of the company member to remove."),
        confirmationToken: z.string().trim().max(4096).optional().describe("Sealed confirmation token returned by the first call. Never invent one."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        removedEmail: z.string(),
        removedRole: z.enum(["admin", "member"]),
        revokedImmediately: z.literal(true),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Remove company member (admin only)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, confirmationToken }) => {
      const rateLimitError = await enforceWriteRateLimit("remove_member");
      if (rateLimitError) return rateLimitError;
      try {
        // Check authorization before creating any confirmation state. A caller
        // without the admin role must receive 403 and must never receive a
        // usable confirmation token for an operation they cannot perform.
        if (ctx.role !== "admin") {
          return {
            isError: true as const,
            content: [
              {
                type: "text" as const,
                text:
                  `403 Forbidden: remove_member requires the "admin" role in "${ctx.orgName}", ` +
                  `but your current role is "${ctx.role}". Ask a company admin to remove a member.`,
              },
            ],
          };
        }
        const confirmationSecret = env.SECURITY_HMAC_SECRET?.trim() || env.BETTER_AUTH_SECRET;
        const confirmationArgs = { email: email.toLowerCase() };
        if (!confirmationToken) {
          const requestState = await sealConfirmation(confirmationSecret, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            tool: "remove_member",
            argumentsValue: confirmationArgs,
            expiresAt: Math.floor(Date.now() / 1_000) + 300,
            nonce: crypto.randomUUID(),
          });
          return {
            isError: true as const,
            content: [{ type: "text" as const, text: `input_required: removing ${email} revokes their company access. Reply with confirmationToken=${requestState} only after the user explicitly confirms.` }],
          };
        }
        const binding = await verifyConfirmation(confirmationSecret, confirmationToken, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          tool: "remove_member",
          argumentsValue: confirmationArgs,
          expiresAt: 0,
        });
        await consumeConfirmationNonce(env.TENANT_KV, ctx.orgId, binding.nonce, binding.expiresAt);
        const removed = await removeCompanyMember(deps.auth, env.DB, ctx, {
          email,
        });
        return {
          content: [{ type: "text", text: removed.summaryText }],
          structuredContent: removed,
        };
      } catch (err) {
        return handleToolError("remove company member", err);
      }
    },
  );

  // =========================================================================
  // 2b. SEARCH BY MEANING (pgvector on Neon + bge-m3 on Workers AI, Step 10)
  // =========================================================================

  // ---- 14. search_sales_policy --------------------------------------------
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search company sales policies",
      description:
        "Search the signed-in company's own policy documents (discounts, returns, credit terms) by MEANING, " +
        "so a question in the user's own words finds the matching rule. Returns up to three rule passages, each with " +
        "`documentId`, `line` (the citation) and `similarity`, or `abstained: true` with no passages when nothing " +
        "is close enough. Does not search orders, customers or products (use list_orders or find_products) and " +
        "never reads another company's documents.",
      inputSchema: z.strictObject({
        question: z
          .string()
          .trim()
          .min(3)
          .max(500)
          .describe(
            "The question in plain words, e.g. 'Can I give a 15% discount to a new customer?'.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        question: z.string(),
        abstained: z
          .boolean()
          .describe("True when no passage met the similarity threshold."),
        passages: z.array(
          z.object({
            documentId: z.string().describe("Document the rule comes from (citation)."),
            documentTitle: z.string(),
            line: z.number().int().positive().describe("Line number of the rule (citation)."),
            text: z.string().describe("The rule text, verbatim."),
            similarity: z.number().describe("Cosine similarity, 1 is identical in meaning."),
          }),
        ),
        closestSimilarity: z.number().nullable(),
        threshold: z.number(),
        embeddingModel: z.string(),
        message: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Search company sales policies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      try {
        const embedder = createEmbedderFromEnv(env);
        const threshold = resolveThreshold(
          embedder,
          "policy",
          env.SEARCH_SIMILARITY_THRESHOLD,
        );
        const [queryVector] = await embedder.embed([question]);
        const outcome = await router.run((client) =>
          searchPolicyPassages(client, ctx.orgId, queryVector!, { threshold }),
        );

        const message = outcome.abstained
          ? POLICY_ABSTAIN_MESSAGE
          : "Answer only from these passages and cite each one by documentId and line.";
        const summaryText = outcome.abstained
          ? `ABSTAINED for "${ctx.orgName}": no policy passage reached similarity ${threshold} (closest: ${outcome.closestSimilarity ?? "none"}). ${POLICY_ABSTAIN_MESSAGE}`
          : `Policy passages for "${ctx.orgName}":\n` +
            outcome.passages
              .map(
                (p) =>
                  `- [${p.documentId} line ${p.line}] ${p.text} (similarity ${p.similarity})`,
              )
              .join("\n");

        const output = {
          organizationId: ctx.orgId,
          question,
          abstained: outcome.abstained,
          passages: outcome.passages,
          closestSimilarity: outcome.closestSimilarity,
          threshold: outcome.threshold,
          embeddingModel: embedder.name,
          message,
          summaryText,
        };
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("search the company's policies", err);
      }
    },
  );

  // ---- 15. find_products ---------------------------------------------------
  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find catalog products for the signed-in company by the MEANING of their plain-sentence descriptions " +
        "(for example 'something to colour rice dishes'), not by exact words. Returns up to three products with " +
        "`sku`, `name`, `description` and `similarity`, or `abstained: true` when nothing matches. Does not search " +
        "sales policies (use search_sales_policy) or order history (use list_orders).",
      inputSchema: z.strictObject({
        request: z
          .string()
          .trim()
          .min(3)
          .max(300)
          .describe("What the user is looking for, in plain words."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5)
          .default(3)
          .describe("Maximum products to return (1 to 5). Defaults to 3."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        request: z.string(),
        abstained: z.boolean(),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            description: z.string(),
            catalogPrice: z.number().nonnegative(),
            similarity: z.number(),
          }),
        ),
        closestSimilarity: z.number().nullable(),
        threshold: z.number(),
        embeddingModel: z.string(),
        message: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Find products by meaning",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ request, limit }) => {
      try {
        const embedder = createEmbedderFromEnv(env);
        const threshold = resolveThreshold(
          embedder,
          "product",
          env.SEARCH_SIMILARITY_THRESHOLD,
        );
        const [queryVector] = await embedder.embed([request]);
        const outcome = await router.run((client) =>
          findProductsByMeaning(client, ctx.orgId, queryVector!, {
            threshold,
            limit,
          }),
        );

        const message = outcome.abstained
          ? PRODUCT_ABSTAIN_MESSAGE
          : "Mention the sku of each product you recommend.";
        const summaryText = outcome.abstained
          ? `ABSTAINED for "${ctx.orgName}": ${PRODUCT_ABSTAIN_MESSAGE} (closest similarity: ${outcome.closestSimilarity ?? "none"}, threshold ${threshold}).`
          : `Products for "${ctx.orgName}":\n` +
            outcome.products
              .map(
                (p) =>
                  `- ${p.sku} ${p.name}: ${p.description} (similarity ${p.similarity})`,
              )
              .join("\n");

        const output = {
          organizationId: ctx.orgId,
          request,
          abstained: outcome.abstained,
          products: outcome.products,
          closestSimilarity: outcome.closestSimilarity,
          threshold: outcome.threshold,
          embeddingModel: embedder.name,
          message,
          summaryText,
        };
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch (err) {
        return handleToolError("find products", err);
      }
    },
  );

  // ---- 16. add_policy_document (Admin only) -------------------------------
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admin only)",
      description:
        "Add a policy document for the signed-in company, or REPLACE its previous version when the same `documentId` " +
        "already exists. The text is split into one passage per rule (one rule per line), each passage is embedded " +
        "with the Workers AI binding, and the replacement is stored in one transaction under forced Row-Level Security. " +
        `Restricted to company admins (403 for members); documents over ${MAX_DOCUMENT_CHARS} characters are refused.`,
      inputSchema: z.strictObject({
        documentId: z
          .string()
          .trim()
          .regex(
            /^[a-z0-9][a-z0-9_-]{0,63}$/,
            "documentId must be lowercase letters, digits, hyphens or underscores (for example 'returns').",
          )
          .describe("Stable document slug, e.g. 'returns'. Reusing a slug replaces that document."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Human-readable document title, e.g. 'Returns Policy'."),
        content: z
          .string()
          .min(1)
          .max(100_000)
          .describe(
            "Full document text with one rule per line (numbered lines such as '1. ...' are fine).",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        documentId: z.string(),
        title: z.string(),
        passagesStored: z.number().int().positive(),
        replacedPassages: z.number().int().nonnegative(),
        embeddingModel: z.string(),
        summaryText: z.string(),
      }),
      annotations: {
        title: "Add or replace a policy document (admin only)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      const rateLimitError = await enforceWriteRateLimit(
        "add_policy_document",
      );
      if (rateLimitError) return rateLimitError;
      if (ctx.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                `403 Forbidden: add_policy_document requires the "admin" role in "${ctx.orgName}", ` +
                `but your current role is "${ctx.role}". Ask a company admin to update policy documents.`,
            },
          ],
        };
      }

      try {
        const rules = splitPolicyDocument(content);
        const embedder = createEmbedderFromEnv(env);
        // Embed BEFORE opening the database transaction so it stays short.
        const vectors = await embedder.embed(rules.map((r) => r.content));
        const stored = await router.run((client) =>
          replacePolicyDocument(client, ctx.orgId, ctx.userId, {
            documentId,
            title,
            rules,
            vectors,
          }),
        );
        const summaryText =
          `Stored "${stored.title}" (${stored.documentId}) for "${ctx.orgName}": ` +
          `${stored.passagesStored} rule passages embedded with ${embedder.name}` +
          `${stored.replacedPassages > 0 ? `, replacing ${stored.replacedPassages} passages of the previous version` : ""}.`;
        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: {
            organizationId: ctx.orgId,
            documentId: stored.documentId,
            title: stored.title,
            passagesStored: stored.passagesStored,
            replacedPassages: stored.replacedPassages,
            embeddingModel: embedder.name,
            summaryText,
          },
        };
      } catch (err) {
        return handleToolError("store the policy document", err);
      }
    },
  );

  // =========================================================================
  // 3. TENANT-SCOPED ACCOUNT NOTE TOOLS (Workers KV via tenantKey)
  // =========================================================================

  // ---- 14. create_note ----------------------------------------------------
  server.registerTool(
    "create_note",
    {
      title: "Create account note",
      description:
        "Save a Stockroom customer account note in Workers KV scoped strictly to the signed-in user " +
        "and company (`org:<orgId>:user:<userId>:note:<noteId>`). Returns the saved note and its `note://` URI.",
      inputSchema: z.strictObject({
        account: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Customer or distributor account name, e.g. 'Karachi Foods'."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .describe("Short headline for the note."),
        body: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("Full note body."),
        category: z
          .enum(NOTE_CATEGORIES)
          .default("general")
          .describe("Note category: call, meeting, follow_up, order, or general."),
        priority: z
          .enum(NOTE_PRIORITIES)
          .default("normal")
          .describe("Follow-up urgency: low, normal, or high."),
      }),
      outputSchema: z.object({
        note: noteSchema,
        resourceUri: z.string(),
      }),
      annotations: {
        title: "Create account note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, body, category, priority }) => {
      const rateLimitError = await enforceWriteRateLimit("create_note");
      if (rateLimitError) return rateLimitError;
      const note: Note = {
        id: generateNoteId(),
        account,
        title,
        body,
        category,
        priority,
        createdAt: new Date().toISOString(),
      };
      try {
        await saveTenantNote(env.TENANT_KV, ctx, note);
        const resourceUri = toNoteResourceUri(note.id);
        return {
          content: [
            {
              type: "text",
              text: `Saved note ${note.id} (${note.account}: "${note.title}") in "${ctx.orgName}". Resource URI: ${resourceUri}`,
            },
          ],
          structuredContent: { note, resourceUri },
        };
      } catch (err) {
        return handleToolError("save account note", err);
      }
    },
  );

  // ---- 15. get_note -------------------------------------------------------
  server.registerTool(
    "get_note",
    {
      title: "Get account note",
      description:
        "Read one of the signed-in user's saved Stockroom account notes by `id` (`note_...`) " +
        "inside their current company.",
      inputSchema: z.strictObject({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("Note ID returned by create_note (e.g. 'note_a1b2c3d4')."),
      }),
      outputSchema: z.object({
        note: noteSchema,
      }),
      annotations: {
        title: "Get account note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (!isValidNoteId(id)) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `Invalid note ID "${id}". Expected "note_" followed by 8 lowercase hex characters.`,
            },
          ],
        };
      }
      try {
        const note = await readTenantNote(env.TENANT_KV, ctx, id);
        if (!note) {
          return {
            isError: true as const,
            content: [
              {
                type: "text" as const,
                text: `Note "${id}" was not found in your "${ctx.orgName}" account notes.`,
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: formatNoteText(note) }],
          structuredContent: { note },
        };
      } catch (err) {
        return handleToolError(`read note "${id}"`, err);
      }
    },
  );

  // =========================================================================
  // 4. TENANT-SCOPED RESOURCES (`order://{orderId}`, `note://{id}`, settings)
  // =========================================================================

  server.registerResource(
    "sales-order",
    new ResourceTemplate("order://{orderId}", {
      list: async () => {
        try {
          const page = await router.run((client) =>
            listOrders(client, ctx.orgId, { limit: 10 }),
          );
          return {
            resources: page.orders.map((o) => ({
              uri: `order://${o.orderId}`,
              name: `${o.orderId} — ${o.customerName}`,
              title: `Order ${o.orderId} (${o.status})`,
              description: `${o.orderDate} · ${o.customerName} (${o.city}) · ${o.lineCount} lines`,
              mimeType: "application/json",
            })),
          };
        } catch {
          return { resources: [] };
        }
      },
    }),
    {
      title: "Stockroom Sales Order",
      description:
        "Read-only sales order record (`order://{orderId}`) scoped to the signed-in user's company.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.orderId)
        ? variables.orderId[0]
        : variables.orderId;
      const orderId = typeof rawId === "string" ? rawId.trim() : "";

      if (!orderId || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid order resource URI "${uri.href}". Expected order://<orderId>.`,
        );
      }

      try {
        const order = await router.run((client) =>
          getOrderById(client, ctx.orgId, orderId),
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(order, null, 2),
            },
          ],
        };
      } catch (err) {
        if (err instanceof ToolValidationError) {
          throw new ResourceNotFoundError(
            uri.href,
            `Order "${orderId}" was not found in your company.`,
          );
        }
        throw err;
      }
    },
  );

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listTenantNotes(env.TENANT_KV, ctx);
        return {
          resources: notes.map((n) => ({
            uri: toNoteResourceUri(n.id),
            name: `${n.account} — ${n.title}`,
            title: `${n.account}: ${n.title}`,
            description: `${n.category} note (${n.priority} priority) created ${n.createdAt}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account Note",
      description:
        "Read-only Stockroom account note (`note://{id}`) scoped to the signed-in user and company.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id)
        ? variables.id[0]
        : variables.id;
      const id = typeof rawId === "string" ? rawId.trim() : "";

      if (!isValidNoteId(id)) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid note resource URI "${uri.href}". Expected note://<note_id>.`,
        );
      }

      const note = await readTenantNote(env.TENANT_KV, ctx, id);
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Account note "${id}" was not found in your "${ctx.orgName}" notes.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(note),
          },
        ],
      };
    },
  );

  server.registerResource(
    "company-settings",
    "stockroom://company/settings",
    {
      title: "Company Settings",
      description:
        "Current currency, fiscal year start, and sales threshold for the signed-in user's company.",
      mimeType: "application/json",
    },
    async (uri) => {
      const settings = await getCompanySettings(env.TENANT_KV, router, ctx);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                organizationId: settings.organizationId,
                organizationName: ctx.orgName,
                currency: settings.currency,
                fiscalYearStart: settings.fiscalYearStart,
                salesThreshold: settings.salesThreshold,
                updatedAt: settings.updatedAt,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // =========================================================================
  // 5. TENANT-SCOPED PROMPTS (Zero company/user IDs accepted as input)
  // =========================================================================

  server.registerPrompt(
    "executive_sales_briefing",
    {
      title: "Executive sales briefing",
      description:
        "Prepare a concise executive sales and threshold briefing for the signed-in user's company.",
      argsSchema: z.strictObject({
        period: z
          .string()
          .max(64)
          .optional()
          .describe("Optional reporting window such as '2026' or 'Q3 2026'."),
      }),
    },
    ({ period }) => {
      const cleanPeriod = period?.trim();
      const windowClause = cleanPeriod
        ? `for reporting period "${cleanPeriod}"`
        : "for all recorded months";
      return {
        description: `Executive sales briefing for "${ctx.orgName}" (${windowClause}).`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Prepare an executive sales briefing strictly for my connected Stockroom company "${ctx.orgName}" ${windowClause}.\n\n` +
                `1. Call get_company_settings to check our company's currency, fiscalYearStart, and salesThreshold.\n` +
                `2. Call get_sales_summary (groupBy="month" and groupBy="customer") and list_orders (limit=5) to inspect recent orders.\n` +
                `3. Highlight any orders exceeding our company's salesThreshold and summarize revenue trends.`,
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_account_notes",
    {
      title: "Summarize account notes",
      description:
        "Summarize saved Stockroom account notes inside the signed-in user's company.",
      argsSchema: z.strictObject({
        tag: z
          .string()
          .max(64)
          .optional()
          .describe("Optional category, priority, or account keyword to focus on."),
      }),
    },
    ({ tag }) => {
      const cleanTag = tag?.trim();
      return {
        description: `Account notes summary for "${ctx.orgName}".`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Summarize my saved Stockroom account notes in "${ctx.orgName}"` +
                `${cleanTag ? ` matching "${cleanTag}"` : ""}. ` +
                `Attach or read my note://{id} resources and group action items by priority.`,
            },
          },
        ],
      };
    },
  );

  return server;
}

