Live `/mcp` URL: https://learn-mcp-step-21.muhammadhuzaifa2.workers.dev/mcp
Staging MCP URL: `https://learn-mcp-step-21-staging.muhammadhuzaifa2.workers.dev/mcp`.

Production and staging use separate Cloudflare Workers, D1 databases, Hyperdrive configurations and auth secrets. Both Hyperdrive configurations currently point to the supplied Step 21 Neon branch. Use another Neon branch for staging before creating test or demo inventory data.

# Stockroom Inventory

## Design

Small distributors need one place to check stock, prepare reorders, and record receipts. Staff can view, compare, and make personal drafts. Managers can submit, receive, or cancel purchase orders. OAuth binds the connection to a company selected at sign-in. D1 rechecks the caller’s current authority on each request. Postgres uses a limited role and forced row-level security. Composite foreign keys tie together only records from the same company.

```mermaid
flowchart LR
    A["Claude or ChatGPT"] -->|"OAuth and MCP"| B["Cloudflare Worker"]
    B -->|"Sign-in and membership"| C["D1"]
    B -->|"Tenant-scoped transaction"| D["Hyperdrive"]
    D --> E["Neon Inventory"]
    B -->|"Company and user key"| G["Durable Object draft"]
    B -->|"MCP Apps resources"| F["Stock, reorder, purchase order, KPIs"]
```

Products, warehouses, suppliers, offers, purchase orders and their lines are separate tables. Stock movements keep an audit of quantities. The current balance is calculated from movements. Purchase-order lines retain the unit price at submission so later catalog price changes preserve the original order.

## Selected extras

The pilot uses two extras based on the written brief. Discovery should confirm these priorities.

- **Reference resources and a weekly stock-check prompt.** A stockroom team needs a repeatable review that combines the catalog, supplier terms and current low stock. A one-off response gives the user no saved starting point. The resource and prompt use the existing Worker and Neon and have no new service charge. If a client doesn’t show resources or prompts, use `get_stock`, `list_suppliers` and `open_reorder_form`.
- **Durable Objects for personal drafts and write limits.** Purchasers may collect quantities over several chats. Conversation history can be lost or can mix old selections with current ones. A company-and-user Durable Object provides consistent drafts and transactional write counting. At pilot volume the SQLite-backed object fits the included Workers allotment. Workers Paid includes one million Durable Object requests per month, then $0.15 per million requests, with storage and duration metered separately. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

| Extra omitted | Pilot decision |
| --- | --- |
| Company SSO | Use the app’s existing sign-in until a pilot customer requests a company identity provider. |
| Enterprise database | Shared tables with forced RLS cover the pilot tenancy requirement. |
| Semantic search | Staff know their SKU, warehouse or supplier codes. Supplier terms fit a structured lookup. |
| KV catalog caching | Stock and supplier quotes use fresh transactional reads. |
| Skills over MCP | The weekly checklist is short enough for a standard MCP prompt. |
| Queues | The pilot enters orders interactively and needs a confirmed CSV volume before adding background imports. |
| Workflows | A staff member and manager coordinate outside the app. Receipt is an explicit tool call. |
| Tasks | No long-running valuation job is in the pilot scope. |
| Events | Staff pull current status when needed. |
| Self-serve Stripe billing | Invoice the managed pilot directly. |
| Directory submission | Invite pilot users through the custom MCP URL. |

## Setup and handover

1. Run `npm ci` from this folder. Copy `.dev.vars.example` to `.dev.vars` and set generated auth and HMAC secrets. For production, create `.dev.vars.production` with independent values for the same two bindings. Both files are ignored by Git.
2. Copy `.env.inventory-admin.example` to `.env.inventory-admin` and set `INVENTORY_OWNER_DATABASE_URL` and `INVENTORY_APP_PASSWORD` for an isolated branch. Run `npm run db:migrate`. The migration command provisions the limited Postgres role on a fresh branch. Its credentials may be used in a direct connection string for Hyperdrive. The owner URL is used only by provisioning scripts.
3. Configure the local Hyperdrive override with the limited role. Apply the D1 auth migrations locally. Start the local Worker and verify OAuth with `npm run smoke -- http://127.0.0.1:8787/mcp`. With a disposable demo OAuth token in `INVENTORY_SMOKE_TOKEN`, the same command reads stock and the widget.
4. Create demo users through sign-up, or enroll operators using Better Auth’s organization membership APIs. Assign manager to the appropriate owner/admin and staff to a member. Use the real D1 organization IDs of two test companies as arguments to `npm run db:seed -- <first-id> <second-id>`. This produces 6 and 42 units of SKU-001 respectively. Seed sample data only in demo companies.
5. For staging and production, follow [RELEASE.md](RELEASE.md). Run the [25-prompt evaluation](evals/results.md) from a separate demo account in each client. Confirm three distinct screens in both clients and link the captured evidence here.

Current limits include USD, complete-order receipts, one personal draft per user, and a reorder picker capped at 100 offers. Filter by SKU to narrow a large catalog. Supplier communication and payment happen outside Inventory. List and read tools also return text and structured results for clients without widgets.

## Evaluation and evidence

- On 2026-12-12, seeded the existing operator's demo company after its first Claude stock lookup returned no rows. A tenant-scoped database read confirmed SKU-001 at 6 units (reorder point 10), SKU-002 at 30 units (reorder point 12), warehouse MAIN and supplier SUP-01. The seed command accepts one existing company or two distinct companies. The live tests below used this same demo company sequentially, so their stock totals differ.
- Static type checking and the Worker build passed. The authenticated local HTTP run exercised OAuth, stock isolation, suppliers, drafts, purchase-order submission and receipt, KPI data and the four widget resources using disposable Postgres.
- The Workers suite passed eight tests including the Postgres integration cases. Headless Chrome also rendered the four standalone widget previews with fixture data.
- Production and staging passed HTTPS OAuth challenge and discovery checks. An authenticated production OAuth smoke test listed all 10 tools, read stock and dashboard data through Neon, and loaded the stock-table widget. The generated test accounts, organizations and OAuth clients were removed from production D1 after the check.

### Live client screenshots reviewed on 2026-12-12

The submitted screenshots show all four MCP Apps screens in Claude and ChatGPT: stock table, reorder form, purchase-order card and inventory dashboard. This verifies the captured main workflow; it does not establish that every evaluation case passed. A separate Claude Desktop run has not been documented.

| Client | Evidence | Observed result |
| --- | --- | --- |
| Claude | [Reorder tool](claude.png), [reorder form and submitted order](claude1.png) | MAIN / SUP-01 / SKU-001, quantity 4 at $2.50, total $10.00. Submitted order: `983dc6cf-3bae-473a-80a8-726e9e5880f6`. |
| Claude | [Order card and stock](claude2.png) | Order details render. SKU-001 changes from 6 to 10 units after the reported receipt. At its reorder point of 10, it correctly remains low stock because the rule is `on_hand <= reorder_point`. |
| Claude | [Dashboard and workflow report](claude3.png) | 40 total units, 2 stocked locations, 1 low-stock location, 1 open purchase order worth $2.50. Draft saving is reported; restoration was not conclusively established in this Claude capture. |
| ChatGPT | [Reorder form and submitted order](chatgpt.png) | MAIN / SUP-01 / SKU-001, quantity 2 at $2.50, total $5.00; notes say "Demo reorder draft". Submitted order: `ee5b19e9-56af-4d80-86a5-d1ceecac8d88`. |
| ChatGPT | [Stock table and dashboard widgets](chatgpt1.png) | SKU-001 shows 12 units. Dashboard shows 42 total units, 2 stocked locations, 0 low-stock locations, 1 open purchase order and $2.50 open order value. |
| ChatGPT | [Draft restoration report](chatgpt2.png) | ChatGPT reports saving and reopening a draft with quantity 2, supplier, warehouse and notes restored. The form in `chatgpt.png` displays those values; the save/reopen tool payloads are not included in these screenshots. |
| ChatGPT | [Receipt report](chatgpt3.png), [dashboard interpretation](chatgpt-dashbaord.png) | ChatGPT reports receiving the $5.00 order once, changing its status to received and stock from 10 to 12. The stock widget corroborates the final quantity. The second-company test is explicitly marked "Not yet tested". |

The remaining open purchase order worth $2.50 is separate from the two received demo orders. Claude's workflow report identifies it as `592ee38f-e210-4f4a-95e1-254ee6d4f738`. It explains why the dashboards still show one open order after the demonstrated receipts.

### Project defence

[Watch the Step 21 defence video](https://drive.google.com/file/d/16X68S65dQywwDkkH5D7JKh5y9AtVccEr/view?usp=sharing).

### Remaining submission evidence

- Live second-company isolation: connect as another company, verify its separate stock, and show that a first-company order cannot be read. Automated/local isolation checks passed, but these screenshots cover only one company.
- Complete the 25-case client evaluation and update [evals/results.md](evals/results.md). The current captures do not prove pagination, staff write rejection, cancellation, duplicate-receipt protection, or every negative case in the evaluation set.
- Add the three-minute demo recording link here.
- Complete the client/classmate discovery session and acceptance record in [CLIENT.md](CLIENT.md). Operator screenshots alone are not client acceptance.
- Add the release/tag link after reviewing, committing, tagging `step-21-done` and pushing in GitHub Desktop.
- Review the reflection below in the learner's own words before submission.

## Three-minute demo

1. Show SKU-001 and low stock in Company A using the stock table (0:00–0:35).
2. Open the reorder form. Save a two-line draft, reopen it, and submit as manager (0:35–1:35).
3. Open the purchase-order card, receive it, and open the dashboard to show the new stock and order count (1:35–2:30).
4. Connect as Company B and show its separate SKU-001 balance and inaccessible Company A order (2:30–3:00).

## Pricing

Quote **USD 79 per company per month** for a managed pilot including 30 minutes of support. Example shared infrastructure cost is about **USD 10.50/month**: $5 Workers Paid, $4.77 for 45 Neon Launch CU-hours, about $0.70 for storage, and a small restore-history allowance. The estimate assumes included branch and Cloudflare quotas. Verify usage and support time after the first pilot month. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Neon plans](https://neon.com/docs/introduction/plans)

A first sales offer to validate is a managed reorder review for a small distributor at USD 35 per completed review. The outcome is a manager-approved list of SKU, warehouse, supplier and quantities ready to record in the distributor’s purchasing process. Fulfillment and payment stay with the client. [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/)

## Reflection

Draft for the learner to review and personalize:

**What I learned:** A complete inventory workflow needs consistent quantities across stock, orders and dashboard tools. The Claude test received 4 units and moved SKU-001 from 6 to 10; the ChatGPT test received another 2 and moved it to 12. MCP Apps let the same server present the stock table, reorder form, order card and dashboard in both clients. Tenant isolation also needs proof beyond a successful single-company demo.

**What was hard and how I got past it:** The first live stock lookup was empty because the connected demo company had no seeded inventory. After checking the authenticated company and seeding its data, the stock tools returned the expected records. The low-stock badge at exactly 10 units initially needed interpretation: the implemented threshold includes equality. Comparing screenshots with actual stock and order values helped distinguish completed workflow evidence from tests still pending.

**What I will learn next on my own:** Complete the live second-company and staff-role checks, inspect draft save/reopen tool results, and finish the negative evaluation cases. Then use a client or classmate session to check whether this reorder workflow matches a distributor's working process.
