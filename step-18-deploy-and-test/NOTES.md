# Step 18 notes — Production deployment and cross-client testing

Live MCP URL: https://learn-mcp-step-18.muhammadhuzaifa2.workers.dev/mcp

## Deployment evidence

- Production Worker: `learn-mcp-step-18`
- Production version ID: `ec60dc3a-c283-4c3f-93fa-314de585e0cc`
- Staging Worker: `learn-mcp-step-18-staging`
- Staging version ID: `38506e04-2c3b-4e9d-ae89-b69747828fe4`
- OAuth authorization-server, OpenID configuration and protected-resource discovery returned HTTP 200.
- Unauthenticated `/mcp` returned HTTP 401 with the expected OAuth Bearer challenge.
- Production and staging use separate Worker resources and separate production secrets.

## Automated checks

- `npm run typecheck`: passed.
- `npm run check:architecture`: passed.
- `git diff --check`: passed.
- Full Vitest run: blocked by the configured external Neon/Hyperdrive test connection hanging; no assertion failure was recorded. This remains an environment/test-infrastructure item to resolve before claiming a clean automated test run.

## Cross-client evidence

The same safe, read-only verification prompt was run after connecting the production MCP server in both clients.

### Claude

- OAuth connection and authenticated company context: PASS.
- Tool and widget availability: PASS; 30 tools and the orders, sales-chart and order-form widgets were available.
- Company settings: PASS.
- Orders and sales widgets: opened successfully, but the connected company has no order/sales rows, so the result is empty-data rather than a fabricated five-order/sales PASS.
- Tenant-scoped product query: safely returned no matching product.
- Tool schemas contained no `org_id`, `tenant_id`, `company_id` or `user_id` input.
- Invalid tenant/user override: rejected/prevented.
- Order form: opened without submitting or creating an order.

### ChatGPT

- OAuth-authenticated Stockroom company context: PASS.
- 30 tools and the orders, sales-chart and order-form widgets: PASS.
- Company settings: PASS; currency PKR, fiscal year start July, sales threshold PKR 100,000.
- Orders: widget and text fallback both worked; the company returned 0 rows and no more pages because its dataset is empty.
- Sales summary: widget and text fallback both worked; 0 orders, 0 units and PKR 0 revenue for the selected period.
- Tenant-scoped policy/product queries: executed safely and abstained when no matching data was found.
- All 30 tool schemas rejected `org_id`, `tenant_id`, `company_id` and `user_id` inputs.
- An attempted extra-argument request was rejected by schema validation before reaching the server.
- Order form: opened successfully; no order was submitted or created.

## Screenshots

- [Claude connection and widgets](./claude.png)
- [Claude evidence report](./claude1.png)
- [ChatGPT connection and widgets](./chatgpt.png)
- [ChatGPT evidence report and tool list](./chatgpt1.png)
- [ChatGPT orders and fallback](./chatgpt2.png)
- [ChatGPT settings, sales summary and tenant checks](./chatgpt3.png)
- [ChatGPT invalid-input rejection and order-form result](./chatgpt4.png)

## Project defence

[Watch the Step 18 defence video](https://drive.google.com/file/d/14vD75A9amy6eDlIf4FDWDoa4G8cEwsFy/view?usp=sharing).

## Remaining submission items

- After reviewing this evidence, create the `step-18-done` tag and push it from GitHub Desktop.
- Resolve the external Neon/Hyperdrive Vitest connection and rerun the full test suite before treating automated testing as fully complete.

## Reflection

What I learned: I learned how to deploy one MCP Worker to separate staging and production environments and verify the same OAuth-protected server in Claude and ChatGPT.

What was hard and how I got past it: The clients initially had empty business data and the automated database tests could not complete through the external connection, so I recorded the empty-data results and the test limitation instead of claiming unsupported passes.

What I will learn next on my own: I will add a safe staging fixture and investigate the Neon/Hyperdrive test connection so the five-order and sales-summary checks can be repeated with real tenant-scoped data and a clean automated run.
