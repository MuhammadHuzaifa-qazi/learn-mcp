# Stockroom Inventory security

The Worker verifies the OAuth token against its own issuer and `/mcp` audience. It obtains the organization and user from verified token claims and rereads membership in D1 on each request. The app maps Better Auth owner/admin to manager and member to staff. Staff can read inventory and save their own drafts. Managers can submit, receive, and cancel orders. Receiving records a complete delivery and creates stock movements in the order transition transaction.

| Threat | Control | Verification |
| --- | --- | --- |
| Credentials for another app or environment | Better Auth signature validation, exact issuer and audience, expiration check, separate environment secrets | OAuth and wrong-audience checks in `test/inventory.test.ts` |
| Cross-company reads or writes | Verified organization identity, strict tools, forced RLS and company-qualified foreign keys | Two-company OAuth requests and direct app-role attempts in the Postgres test suite |
| Stale role or removal | Check D1 authority on every MCP request | Demote and then remove a user while reusing the access token |
| Changed or repeated cancellation | Form elicitation or a two-call fallback, sealed five-minute state, transactional nonce claim | Confirmation binding and cross-company/replay tests |
| Duplicate receipt or order | Transactional status change, unique stock-movement keys, and submission ID bound to an order payload | Concurrent receive and same-ID tests |
| Prompt injection from supplier or order notes | Return notes as marked untrusted data. Keep tool authorization in server code. React renders notes as text. | Stored-note tests and S08/M09 in the client evaluation |
| Draft disclosure and write bursts | Durable Object identity includes verified company and user. Per-user write counter is transactional. | Two-user, two-company and concurrent-limit tests |
| Database credential or payload leakage | Only Hyperdrive connects from the Worker. The limited role accesses Inventory tables. Logs contain request and tool metadata with no tool arguments. | Review grants in the migration and check Workers Logs after staging |
| OAuth metadata redirection | HTTPS-only CIMD fetch, public-routability validation, and redirect refusal | Inspect the deployed OAuth client flow and test blocked URLs in the Workers suite |

The HMAC token proves the server issued a confirmation for this actor and action. Clients that lack form support rely on the model or caller to present the explicit approval before retrying. Staging and production should use distinct D1 databases, Hyperdrive configurations, secrets, and Neon branches or databases.
