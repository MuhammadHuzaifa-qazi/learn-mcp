import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
  KPI_CARD_HTML,
  REPORT_CARD_HTML,
  BILLING_PLAN_HTML,
} from "../dist/widgets/index.ts";

export const ORDERS_TABLE_RESOURCE_URI = "ui://widgets/orders-table.html";
export const SALES_CHART_RESOURCE_URI = "ui://widgets/sales-chart.html";
export const ORDER_FORM_RESOURCE_URI = "ui://widgets/order-form.html";
export const TASK_STATUS_RESOURCE_URI = "ui://widgets/task-status.html";
export const KPI_CARD_RESOURCE_URI = "ui://widgets/kpi-card.html";
export const REPORT_CARD_RESOURCE_URI = "ui://widgets/report-card.html";
export const BILLING_PLAN_RESOURCE_URI = "ui://widgets/billing-plan.html";

/**
 * Safe ceiling well under the ~150,000-character host truncation limit in
 * claude.ai and Claude Desktop (`build-mcp-app/references/payload-budgeting.md`).
 */
export const MAX_WIDGET_PAYLOAD_CHARS = 130_000;

/**
 * Ensures an array inside a widget tool payload stays safely below `maxChars`,
 * reporting how many trailing items were omitted so the widget can tell the user.
 */
export function budgetWidgetRows<T>(
  rows: readonly T[],
  maxChars = MAX_WIDGET_PAYLOAD_CHARS,
): { items: T[]; truncatedCount: number } {
  const serialized = JSON.stringify(rows);
  if (serialized.length <= maxChars) {
    return { items: [...rows], truncatedCount: 0 };
  }

  const kept: T[] = [];
  let usedChars = 2; // '[' and ']'
  for (const row of rows) {
    const rowJson = JSON.stringify(row);
    const nextChars = usedChars + rowJson.length + (kept.length > 0 ? 1 : 0);
    if (nextChars > maxChars) {
      break;
    }
    kept.push(row);
    usedChars = nextChars;
  }

  return {
    items: kept,
    truncatedCount: Math.max(0, rows.length - kept.length),
  };
}

/**
 * Strict default-deny iframe Content Security Policy metadata.
 * All three React widgets inline their JavaScript and CSS at build time and reach
 * live data exclusively through `app.callServerTool(...)` via the host.
 */
const SELF_CONTAINED_WIDGET_META = {
  ui: {
    prefersBorder: true,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
      baseUriDomains: [] as string[],
    },
  },
};

/**
 * Registers Stockroom's three self-contained React MCP Apps widgets (`ui://`)
 * using standard `@modelcontextprotocol/ext-apps/server` helpers so the same
 * server renders interactive screens in both Claude and ChatGPT.
 */
export function registerStockroomWidgets(server: McpServer): void {
  registerAppResource(server, "Stockroom Billing Plan", BILLING_PLAN_RESOURCE_URI, { description: "Plan and tenant-scoped monthly usage for Stockroom.", _meta: SELF_CONTAINED_WIDGET_META }, async () => ({
    contents: [{ uri: BILLING_PLAN_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: BILLING_PLAN_HTML, _meta: SELF_CONTAINED_WIDGET_META }],
  }));
  registerAppResource(
    server,
    "Stockroom Orders Table",
    ORDERS_TABLE_RESOURCE_URI,
    {
      description:
        "Interactive React table of the signed-in company's sales orders with status filters, customer search, expandable line items, and cursor pagination via list_orders.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
          _meta: SELF_CONTAINED_WIDGET_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    SALES_CHART_RESOURCE_URI,
    {
      description:
        "Interactive React bar chart and KPI summary of paid and shipped sales grouped by month, product, or customer for the signed-in company.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
          _meta: SELF_CONTAINED_WIDGET_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Order Entry Form",
    ORDER_FORM_RESOURCE_URI,
    {
      description:
        "Interactive React order-entry form populated with the signed-in company's customers and active catalog products; submits orders back to create_order via app.callServerTool.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
          _meta: SELF_CONTAINED_WIDGET_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Task Status",
    TASK_STATUS_RESOURCE_URI,
    {
      description:
        "Interactive status card for a long-running sales report task, including progress, input-required, completed and failed states.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
          _meta: SELF_CONTAINED_WIDGET_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom KPI Card",
    KPI_CARD_RESOURCE_URI,
    {
      description:
        "Compact approved KPI card for one tenant-scoped sales metric such as revenue, orders, units, or conversion context.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [{
        uri: KPI_CARD_RESOURCE_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: KPI_CARD_HTML,
        _meta: SELF_CONTAINED_WIDGET_META,
      }],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Report Card",
    REPORT_CARD_RESOURCE_URI,
    {
      description:
        "Approved report summary card for a completed or in-progress sales insight, with safe text fallback and tenant context.",
      _meta: SELF_CONTAINED_WIDGET_META,
    },
    async () => ({
      contents: [{
        uri: REPORT_CARD_RESOURCE_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: REPORT_CARD_HTML,
        _meta: SELF_CONTAINED_WIDGET_META,
      }],
    }),
  );
}
