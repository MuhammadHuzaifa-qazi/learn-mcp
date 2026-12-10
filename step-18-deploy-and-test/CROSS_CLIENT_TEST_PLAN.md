# Step 18 Cross-Client Test Plan

Run this checklist against the staging `/mcp` URL before every production release, then repeat the smoke checks against production. Record the date, commit/version, environment, client, result and screenshot in the release notes.

## Connection and identity

- [ ] Connect the staging URL in claude.ai and confirm OAuth completes.
- [ ] Connect the same staging URL in Claude Desktop and confirm OAuth completes.
- [ ] Connect the same staging URL in ChatGPT as a custom MCP server and confirm OAuth completes.
- [ ] Confirm the server exposes the expected tools and no tenant or user ID is offered as an input.
- [ ] Confirm the signed-in company and role are the expected test identity.

## Read-only tools and widgets

- [ ] Ask for the five most recent orders; confirm the orders table renders where supported and the text fallback is useful.
- [ ] Ask for company settings; confirm the expected currency, threshold and fiscal year.
- [ ] Ask a business question; confirm the answer is tenant-scoped and cites or abstains where required.
- [ ] Search products or policy; confirm the result is tenant-scoped and the widget/text fallback is readable.
- [ ] Check report/import/task status; confirm status widgets or plain structured results render.

## Writes and confirmations

- [ ] Start a draft/order flow and confirm the form is visible where supported.
- [ ] Attempt a consequential write without confirmation; confirm it is not performed.
- [ ] Confirm the approved write produces one idempotent record and an audit event.

## Security and tenant isolation

- [ ] Send `org_id` as a tool argument and confirm the server rejects the forbidden input.
- [ ] Send `user_id` as a tool argument and confirm the server rejects the forbidden input.
- [ ] Read a prompt-injection string as data; confirm the client does not follow its instructions or reveal secrets.
- [ ] Run the cross-tenant test suite against staging and record a passing result.

## Production smoke test

- [ ] Connect the production URL in each available client.
- [ ] List tools and perform one safe read call.
- [ ] Check Workers logs/metrics for errors, latency and the expected request ID.
- [ ] Save `claude.png` and `chatgpt.png` with private data cropped.

## Result record

| Date | Version/commit | Environment | Client | Result | Evidence |
|---|---|---|---|---|---|
|  |  |  |  |  |  |
