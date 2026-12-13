# Step 15: Events — notes

Live MCP URL: https://learn-mcp-step-15.muhammadhuzaifa1.workers.dev/mcp

## What I built

- Added the beta `io.modelcontextprotocol/events` adapter with `events/list`, `events/poll`, and webhook `events/subscribe`/`events/unsubscribe`.
- Added `order.created` and `sales.threshold_reached` with small tenant-scoped payloads.
- Added a Neon transactional outbox (`0014_events.sql`), step-scoped Queue delivery, and per-user Durable Object subscriptions with duplicate-delivery protection.
- Added `list_recent_events` for clients that do not support Events, and kept the Step 14 Tasks and widgets flow available.
- Webhook destinations require HTTPS and reject local/private hosts; redirects are not followed.

## Verification

- Local deterministic Vitest suite: 9 files passed and 32 tests passed; 17 tests requiring external Neon/AI access were skipped in the local test environment.
- Events and Tasks adapter tests passed; tenant-isolation unit tests passed. The external Neon tenant check could not connect from this environment, so it was not claimed as a local pass.
- TypeScript and widget typechecks passed.
- Dev and production Neon migrations applied, including `0014_events.sql`; `stockroom_app` was configured without `BYPASSRLS`.
- Deployed Worker: `learn-mcp-step-15`; the initial deployment was `f7762c4c-f45a-4ea7-9d90-a4a45de1a6bd`, and the response-shape fixes are live in deployment `8d99b471-7573-40e8-8842-aaa806a2f345`.
- After live client verification exposed two response-shape issues, removed the invalid `emittedEvents` requirement from `get_order` and made the fallback event summary include `eventId`, `orderId`, `total`, `customerName`, and `cursor`. The fix was deployed as version `8d99b471-7573-40e8-8842-aaa806a2f345`.
- Live root and OAuth discovery returned HTTP 200; unauthenticated `/mcp` correctly returned HTTP 401.
- The authenticated Step 15 shared company was seeded with 7 customers, 8 products and 16 baseline orders. Fresh Claude and ChatGPT screenshots show the populated OrderForm with valid server-returned records and an explicit confirmation gate before the write.

## Design choice

Subscriptions live in each user's `UserState` Durable Object because user-specific webhook state and delivery deduplication stay strongly consistent. The Queue consumer re-checks active company membership before delivering and uses the event's verified tenant envelope. Company-wide threshold events therefore fan out only to members of the same company.

## Client evidence

The fresh Claude verification screenshots show the deployed fallback end to end. `list_recent_events(name="order.created")` returned four events with `eventId`, `orderId`, `total`, `customerName`, `cursor` and `occurredAt`; the event with cursor `4` matched `ORD-20261209-394EFF` exactly. `get_order` then confirmed the same order ID, `paid` status, PKR 2,750 total, Al-Noor Superstore, product and quantity 1. No `orgId`, `userId`, `tenantId`, customer ID or product ID was supplied as a tool argument.

The fresh ChatGPT screenshot shows the connected server's OrdersTable and the newly created order rendered with its ID, customer, product, quantity, total and status. The earlier ChatGPT screenshot also showed a second test order as pending under a different order ID; that does not invalidate the exact Claude verification for `ORD-20261209-394EFF`, but it is retained as a record of the separate test data rather than treated as the target event.

Native Events support remains client-dependent: Claude's current support status does not expose native Events delivery, while the portable `list_recent_events` fallback is verified above. The server still implements poll, push and webhook adapters, Queue delivery, tenant envelopes and duplicate protection; the live client evidence claims only the fallback path.

Project-defence link: [Watch the Step 15 defence video](https://drive.google.com/file/d/1r_HODMIQ4E6bUnNnc2N-us9Z0DAL23qP/view?usp=sharing).

## Reflection

What I learned: A transactional outbox, Queue and MCP Events delivery modes connect business changes to an agent without blocking the write.

What was hard and how I got past it: I preserved the Step 14 migration checksum, put new schema in `0014_events.sql`, and added adapter and tenant tests.

What I will learn next on my own: I will build a small authenticated MCP Events client that resumes cursors and verifies webhook signatures.
