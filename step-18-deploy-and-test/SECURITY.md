# Stockroom Step 18 Security Model

## Scope and trust boundaries

The protected assets are company-scoped Neon rows, D1 memberships and OAuth tokens, Workers KV notes, Durable Object state, queues, Workflows, Tasks, Events, widget HTML and the audit trail. The trust boundary is the `/mcp` authentication callback: issuer, audience and expiry are checked before a live D1 membership lookup supplies the tenant context. Tool arguments, database text, imports, event payloads and widget input are untrusted data.

## Ranked threats and controls

| Risk | Attacker / entry point | Control | Proof |
|---|---|---|---|
| Token for another service accepted | Stolen or mis-issued bearer at `/mcp` | Better Auth verification plus explicit issuer, exact `/mcp` audience and expiry checks; no token passthrough | `test/security/security.test.ts` token claims tests |
| Cross-tenant data access | Guessed IDs, forged arguments, shared caches or stale membership | Tenant IDs come only from the verified token; forbidden identity keys are rejected; Neon RLS, tenant router and private cache scope remain in force | Existing tenancy tests plus Step 18 security tests |
| Destructive confirmation replay/tampering | Changed order/member, expired state or another company retries a token | HMAC seal binds company, user, tool, arguments, nonce and expiry; retry must verify the same binding | Confirmation tests |
| Prompt injection | Outsider-controlled customer/product/note/import/event text | Results mark external text as untrusted; widgets render text as text, never HTML; data cannot authorize writes | Injection regression test |
| Oversized/malformed input | Malicious tool caller or accidental huge request | Strict Zod objects, bounded lengths/ranges/enums and server-side validation | Existing schema tests and security tests |
| Stale authority in background work | User removed/demoted after queue/task/workflow starts | `verifyTenantEnvelope` runs immediately before consequential actions | Existing queue/workflow removal and demotion tests |
| Secret or PII leakage | Logs, errors, tool output or git | Wrangler secrets, redacted audit metadata, no raw arguments/tokens, `.dev.vars` ignored | Redaction and repository hygiene tests |
| Abuse/cost exhaustion | Repeated writes or large reads | Per-user Durable Object write limits, bounded pagination/imports and audit metadata | Existing rate-limit and validation tests |

## Operational rules

- Rotate `BETTER_AUTH_SECRET`, `SECURITY_HMAC_SECRET`, `CONNECTOR_PASSWORD`, Neon owner credentials and Workers AI tokens in Cloudflare/Wrangler immediately if exposed. Never reuse an exposed value.
- Audit rows contain only tenant/user/request identifiers, tool name, outcome and timestamp. They intentionally do not contain arguments, access tokens, customer phone numbers or full imported text.
- Downstream services receive server credentials only; the caller's OAuth bearer is never forwarded.
- A security failure is fail-closed: return `401` for invalid authentication and `403` for a valid identity without current company authority.

## Scope limitation

Native Tasks, Events and elicitation support varies by client. The server keeps the protocol handlers and a plain-tool fallback so Claude and ChatGPT can still verify the protected behavior.

