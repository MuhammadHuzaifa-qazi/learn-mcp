Live `/mcp` URL: https://learn-mcp-step-20.muhammadhuzaifa2.workers.dev/mcp

# Step 20 notes

## What I built

I added Stockroom billing and distribution foundations: Free, Pro and Team
plans, tenant-scoped usage counters in a Durable Object, Stripe test-mode
Checkout and raw-body webhook verification, idempotent and ordered billing
events, the `get_my_plan` usage widget, server-side plan checks, and runtime
checks for queued imports and reports.

## Deployment and evidence

- `claude.png` and `claude1.png`: Claude successfully called `get_my_plan`,
  showing Free, 9/100 calls and 91 remaining, and returned a Stripe Pro
  Checkout URL without claiming an upgrade.
- `chatgpt.png` and `chatgpt1.png`: ChatGPT successfully called `get_my_plan`,
  showing Free, 11/100 calls and 89 remaining. `start_plan_upgrade` returned
  `checkout created`, `payment_status: pending_webhook`, and an external
  Stripe Checkout link without claiming an upgrade.
- `strip_ss.png`: Stripe Workbench shows a successful `200 OK` delivery to the
  production webhook endpoint. The displayed event is `customer.created`, so
  this proves delivery only, not a completed Pro checkout.
- Typecheck and the targeted billing-usage tests passed. The implementation
  includes non-admin, tenant-binding, duplicate/out-of-order event,
  concurrent-limit and queued-work cancellation protections.

## Evidence still required for a fully closed checklist

- Complete the Stripe test Checkout, then call `get_my_plan` in both clients
  and capture the confirmed Pro result.
- Capture the exact usage-limit refusal after the limit is reached in both
  clients; the current screenshots show counters but not the limit reached.

## Reflection

What I learned: Billing state must be decided by the server and confirmed by a
verified Stripe webhook; the chat client is not proof of payment.

What was hard and how I got past it: Different MCP clients advertise different
elicitation capabilities, so I added a normal Checkout-URL fallback for clients
that do not support URL elicitation, then tested the flow in Claude and ChatGPT.

What I will learn next on my own: I will complete the Stripe test payment and
verify the Pro upgrade and usage-limit refusal in both clients before submitting
the final checklist.
