# Stockroom Inventory pilot proposal

## Discovery record

This proposal uses Stockroom’s fictional capstone brief. A 30-minute client or classmate interview is pending. Ask them to demonstrate where stock counts live, how they decide when to reorder, how orders are reviewed, what happens on receipt, and where a draft currently gets lost. Ask whether a weekly review and a supplier reference would replace work they actually do.

## Pilot scope

A small distributor can check stock by SKU and warehouse, find supplier choices, resume personal reorder drafts, and have a manager record, receive, or cancel internal purchase orders. A dashboard shows low stock and open purchase orders. Staff use their existing MCP-capable Claude or ChatGPT account. The pilot uses USD and full-order receipts. Supplier dispatch, partial receipts, SSO, billing, CSV imports, and public distribution are outside the proposed scope.

## Proposed price

**USD 79 per company per month** for a small pilot with managed hosting and up to 30 minutes of support monthly. Quote to confirm after measuring actual traffic and operator time. A paid infrastructure model budgets about **USD 10.50/month shared** for a Cloudflare Workers minimum of $5 and Neon Launch with 45 CU-hours, 2 GB-month of storage, and small restore-history usage. This assumes included Cloudflare metering and branch allowances. The margin covers monitoring, maintenance, onboarding, and support. Client-managed AI subscriptions and taxes are billed separately where applicable. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Neon plans](https://neon.com/docs/introduction/plans)

## Pilot acceptance

These are proposed criteria. Replace them with the client’s words during discovery, then record their actual results after the live demo.

| Proposed criterion | Result | Evidence |
| --- | --- | --- |
| I can see how many units of SKU-001 are in MAIN. | Pending | Staging client run |
| As staff, I can save a reorder draft and resume it in a later chat. | Pending | Save and reopen |
| As manager, I can record a two-line PO and open its details. | Pending | Order ID and card |
| When I receive a full order twice, the stock only increases once. | Pending | Before and after stock |
| When I connect as a different company, I cannot read the first company’s order. | Pending | Second account test |

## Live demo feedback

Pending client session. Record who tested, the workflow they tried, the friction they observed, and the resulting scope change or decision.
