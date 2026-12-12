import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { STOCK_TABLE_HTML, REORDER_FORM_HTML, PURCHASE_ORDER_HTML, INVENTORY_KPIS_HTML } from "../dist/widgets/index.ts";

export const widgets = {
  stock: "ui://widgets/stock-table.html",
  reorder: "ui://widgets/reorder-form.html",
  order: "ui://widgets/purchase-order.html",
  kpis: "ui://widgets/inventory-kpis.html",
};

export function registerWidgets(server: McpServer): void {
  const resources = [
    ["Stock table", widgets.stock, STOCK_TABLE_HTML],
    ["Reorder form", widgets.reorder, REORDER_FORM_HTML],
    ["Purchase order card", widgets.order, PURCHASE_ORDER_HTML],
    ["Inventory dashboard", widgets.kpis, INVENTORY_KPIS_HTML],
  ] as const;
  const metadata = { ui: { csp: { connectDomains: [], resourceDomains: [] } } };
  for (const [title, uri, text] of resources) {
    registerAppResource(server, title, uri, { _meta: metadata }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: metadata }],
    }));
  }
}
