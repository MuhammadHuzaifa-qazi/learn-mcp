Live MCP URL: https://learn-mcp-step-11.muhammadhuzaifa.workers.dev/mcp

# Step 11: Per-User State with Durable Objects — Notes

## What Was Built
- **`UserState` Durable Object ([src/user-state.ts](src/user-state.ts)):** SQLite-backed Durable Object bound as `USER_STATE` in `wrangler.jsonc`, named strictly from verified OAuth tenant context via `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`), never from tool input.
- **Stateless `/mcp` handler:** Keeps Cloudflare's `createMcpHandler` stateless while delegating per-user mutable state (draft orders, write-tool rate limits, 24h cleanup alarms) to `UserState`.
- **Draft Order Tools ([src/server.ts](src/server.ts)):**
  - `add_to_draft`: Builds or updates a per-user draft order across multiple messages and schedules a 24-hour inactivity alarm.
  - `view_draft`: Read-only inspection of the current draft order.
  - `clear_draft`: Discards the current draft and cancels its alarm.
  - `submit_draft`: Validates the draft, saves the order in Neon using `createOrder` with `draftOrderId` as an idempotency key, and clears the draft only after the Neon transaction commits.
- **Per-User Write Rate Limit:** Exact sliding-window limit of **20 write-tool calls per user per minute** enforced at the start of every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`, `create_note`), returning a clear recoverable error with `retryAfterSeconds` and `resetAt`.
- **24-Hour Alarm Cleanup:** `UserState.alarm()` automatically deletes drafts left untouched for 24 hours.

## Verification
- `npm run typecheck`: Passed (0 errors).
- Vitest (`@cloudflare/vitest-plugin`):
  - `test/durable-objects/user-state.test.ts`: 4/4 passed (cross-tenant isolation for identical `userId` across companies, 24h alarm cleanup, 25 truly simultaneous calls enforcing exact 20/min limit, and multi-call draft -> Neon `submit_draft`).
  - `test/tenancy/multi-tenancy.test.ts`: 10/10 passed.
  - `test/widgets/mcp-apps-widgets.test.ts`, `test/search/semantic-search.test.ts`, `test/skills/skills-over-mcp.test.ts`: All passed.
- Cross-client live testing on `https://learn-mcp-step-11.muhammadhuzaifa.workers.dev/mcp`:
  - **Claude:** Built draft order (`SKU-RICE-25KG × 3`, `SKU-OIL-5L × 2`) for `CUST-01` and submitted `ORD-DRAFT-20261208-96F710B0` (PKR 28,100); `list_orders` rendered `OrdersTable` widget (`claude.png`, `claude2.png`).
  - **ChatGPT:** Built and submitted `ORD-DRAFT-20261208-9C878CCC` (PKR 28,100) and rendered `OrdersTable` (`chatgpt.png`, `chatgpt1.png`).

## Reflection
- **What I learned:** (Write 1 sentence in your own words about what you learned building Durable Objects, draft orders, and per-user rate limits.)
- **What was hard and how I got past it:** (Write 1 sentence in your own words — e.g., hitting the 10-Hyperdrive free limit and fixing the Worker-to-Hyperdrive non-SSL socket error `ssl: false`.)
- **What I will learn next on my own:** (Write 1 sentence in your own words about what you want to explore next, e.g., Cloudflare Queues in Step 12 or SQLite queries inside Durable Objects.)
