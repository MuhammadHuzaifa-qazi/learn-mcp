https://learn-mcp-step-09.muhammadhuzaifa.workers.dev/mcp

# Step 09 Notes — Generative UI with MCP Apps

## What Was Built

1. **Self-Contained React + Vite Widget Build (`npm run build:widgets`):**
   - `scripts/build-widgets.ts` bundles three React 19 + `@modelcontextprotocol/ext-apps/react` widgets using Vite and `vite-plugin-singlefile` into self-contained single-file HTML bundles (`dist/widgets/*.html`, git-ignored) with all JavaScript and CSS inlined and zero external CDN imports.
   - `npm run dev`, `npm run test`, `npm run typecheck`, and `npm run deploy` automatically run `npm run build:widgets` first so widget bundles are always current.

2. **Three Portable MCP Apps Widgets (`ui://` Resources + Tool Links):**
   - **`OrdersTable` (`ui://widgets/orders-table.html` -> `list_orders`):** Interactive sales orders table with status filter pills (`All`, `Pending`, `Paid`, `Shipped`, `Cancelled`), customer search, inline expandable order line items, cursor pagination (`First Page` / `Next Page` via `app.callServerTool`), and an *"Ask Assistant"* chat follow-up button (`app.sendMessage`).
   - **`SalesChart` (`ui://widgets/sales-chart.html` -> `get_sales_summary`):** KPI summary cards (`Total Revenue`, `Paid / Shipped Orders`, `Units Sold`), visual bar chart with accessible screen-reader table, live `By Month` / `By Product` / `By Customer` dimension toggles (`app.callServerTool`), and `Revenue` / `Units` metric switchers.
   - **`OrderForm` (`ui://widgets/order-form.html` -> `open_order_form`, submits via `create_order`):** Pre-loads the signed-in company's customers and active catalog products (with live `catalog_price` and company `currency`), calculates line/order totals live, and calls `app.callServerTool({ name: "create_order", arguments: ... })` through the host on submit to write the order transactionally in Neon Postgres.

3. **Portability, Payload Budgeting, and Security:**
   - Uses standard `@modelcontextprotocol/ext-apps` (`2.0.4`) APIs only (`useApp`, `useHostStyles`, `useDocumentTheme`, `registerAppTool`, `registerAppResource`, `RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"`), with zero `window.openai` or client-only APIs.
   - Every widget-linked tool returns both a concise human-readable `content` text summary (fallback for non-UI clients) and Zod-validated `structuredContent` capped below `130,000` characters (`budgetWidgetRows`).
   - Every `ui://` resource declares a default-deny iframe CSP (`connectDomains: []`, `resourceDomains: []`, `baseUriDomains: []`), honors host light/dark themes (`<meta name="color-scheme" content="light dark" />` + host CSS variables), and renders all database strings strictly as React text nodes (never `innerHTML`).

4. **Multi-Tenant Isolation:**
   - Every widget displays only the signed-in company's records (`Karachi Wholesale Distributors` in `PKR` on `shared` `neondb`; `Indus Hypermarket Enterprise` in `USD` on dedicated `stockroom_enterprise`).
   - Every `app.callServerTool` callback (`list_orders`, `get_sales_summary`, `create_order`) passes through `requireMcpAuth`, live D1 membership/role verification (`resolveTenantContext`), `checkForbiddenTenantOverrideInJsonRpc`, and `router.run` (`set_config('app.tenant_id', $1, true)` under forced PostgreSQL RLS).

---

## Example Prompts That Select Each Widget

1. **Triggers `OrdersTable` (`list_orders`):**
   - *"Show me our company's recent sales orders."*
   - *"List all paid orders in an orders table."*
2. **Triggers `SalesChart` (`get_sales_summary`):**
   - *"Show me a monthly sales revenue chart for 2026."*
   - *"Chart our top products by paid and shipped sales."*
3. **Triggers `OrderForm` (`open_order_form` -> `create_order`):**
   - *"Open an order form so I can place a new customer order."*
   - *"I want to enter a new order interactively — show me the order form."*

---

## Cross-Client Portability Checklist (Claude & ChatGPT)

- [x] **Rendering:** `OrdersTable`, `SalesChart`, and `OrderForm` render inline inside the sandboxed frame in Claude and ChatGPT without external network/CSP errors.
- [x] **Theming:** Light and dark mode toggle cleanly via host CSS custom properties and `color-scheme: light dark` with transparent outer card framing.
- [x] **Tool Callbacks (`app.callServerTool`):** Status filters & pagination in `OrdersTable`, dimension switching in `SalesChart`, and order creation (`create_order`) in `OrderForm` round-trip through the host and update the widget state.
- [x] **Error & Empty States:** Duplicate products in `OrderForm` or zero-match filters in `OrdersTable` show inline recoverable alerts instead of blank frames, and text summaries remain readable if widgets are collapsed.
- **Client behaviour notes:** Claude Desktop aggressively caches `ui://` resources across reloads (fully quit with Alt+F4 / Cmd+Q after updating widget HTML); ChatGPT mounts a fresh sandboxed frame per tool call and displays its text summary alongside the interactive card.

---

## Reflection

- **What I learned:** I learned how MCP Apps separates data tools from `ui://` HTML resources (`text/html;profile=mcp-app`) so one self-contained React bundle built with `@modelcontextprotocol/ext-apps` renders safely inside sandboxed iframes in both Claude and ChatGPT while still calling server tools back through the host.
- **What was hard and how I got past it:** Keeping widget bundles completely self-contained under strict iframe CSP and ensuring `resources/list` stayed fast and resilient even before a database connection opened took careful testing; bundling everything inline with Vite single-file output and testing `resources/list`, `resources/read`, and `tools/call` inside Cloudflare's Vitest runtime caught every edge case early.
- **What I will learn next on my own:** Next, I will explore packaging reusable multi-step workflows and company-specific procedures with Skills over MCP in Step 10 so the model combines domain rules with these interactive screens automatically.
