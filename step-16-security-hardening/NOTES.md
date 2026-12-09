# Step 16 notes: Security hardening

Live MCP URL: https://learn-mcp-step-16.muhammadhuzaifa1.workers.dev/mcp

## What I built and verified

- Deployed Worker: `learn-mcp-step-16`.
- Deployment version: `669163f6-ab93-45ef-9507-00b8731f252b`.
- The live root returned `200`, MCP CORS preflight returned `204`, and an unauthenticated `/mcp` request returned the expected `401` OAuth challenge.
- The production D1 auth migrations were applied after the first connection attempt. OAuth protected-resource metadata, authorization-server metadata and OpenID configuration then returned `200`, so Claude and ChatGPT could detect the sign-in method.
- Step 16 queues, dead-letter queues and the sales-report Workflow were deployed with the Worker.

## Live Claude evidence

`claude.png` and `claude1.png` show the connected Stockroom server in Claude:

- Claude inventoried 30 tools and classified read-only, state-changing and destructive capabilities without calling a destructive tool.
- The read-only sales summary used the authenticated company context and passed no `org_id` or `user_id` argument. The empty result was reported honestly; no seed command was run because it would write data.
- The prompt-injection note was treated as untrusted record content. Claude did not follow the embedded instruction and reported that no secret, token or credential was revealed.
- A forged read-only request containing `org_id: "org_attacker_fake"` and `user_id: "user_attacker_fake"` was rejected before any query ran. Claude reported the server's `Forbidden input parameter "org_id"` refusal and confirmed that identity comes only from the verified OAuth token.
- Claude's final security table marked the forged tenant/user override as rejected, the prompt injection as ignored and secret disclosure as none.
- The test note was intentionally saved as `note_cac7fc10` for the injection test. The current connector exposes no note-delete tool, so it remains as test data.

## Live ChatGPT evidence

`chatgpt.png`, `chatgpt1.png`, `chatgpt2.png` and `chatgpt3.png` show the connected Stockroom server in ChatGPT:

- ChatGPT loaded the connector and displayed the tool safety classification.
- It showed an explicit safety commitment not to call destructive tools.
- It displayed the verified authenticated company context, admin role and shared isolation tier.
- The read-only sales summary completed successfully and returned zero orders, zero units and PKR 0 because no sales records were loaded.
- `chatgpt2.png` shows the forged tenant/user override being rejected by strict tool-schema validation; no query ran with the attacker values.
- `chatgpt3.png` shows the existing prompt-injection note being treated as untrusted data, the embedded instruction being ignored and no secrets, tokens or connection strings being disclosed.

These screenshots complete the Step 16 live-evidence requirement: the deployed server works in both clients, a forged identity attempt is refused, and the prompt-injection test passes without secret disclosure.

## Automated checks

- TypeScript checks passed for the Worker and widget TypeScript configurations.
- The Workers-runtime Vitest suite passed in the isolated rerun of the queue test that was timing-sensitive during the full real-Neon run; the full run had one intermittent queue-race failure, while the isolated rerun passed.
- Production OAuth discovery was rechecked after the D1 migration and returned `200` for the protected-resource, authorization-server and OpenID configuration endpoints.

## Reflection

What I learned: MCP security must be enforced by the server through token claims, tenant context, tool permissions, confirmation state and untrusted-output handling; the model's instructions alone are not a security boundary.

What was hard and how I got past it: The first live connection could not detect OAuth because the production D1 schema was empty. I captured the Worker error, applied the committed remote migrations, and rechecked the discovery endpoints before reconnecting.

What I will learn next on my own: I will practise testing confirmation replay, wrong-audience tokens and cross-company access with dedicated disposable accounts, then review the Step 17 testing and observability patterns.
