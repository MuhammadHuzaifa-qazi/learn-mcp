# Step 17 notes: Testing, evals and observability

Live MCP URL: https://learn-mcp-step-17.muhammadhuzaifa1.workers.dev/mcp

## Deployment

- Worker deployed as `learn-mcp-step-17`.
- Version ID: `4a79a551-e2f0-401e-94e7-91678268b16d`.
- Root health returned HTTP 200.
- OAuth protected-resource, authorization-server and OpenID discovery returned HTTP 200.
- Unauthenticated `/mcp` returned HTTP 401 with the expected OAuth challenge.
- Step 17 has separate D1, KV, Hyperdrive, queues, DLQs and Workflow bindings.

## Automated checks

- `npm run typecheck`: passed.
- `npm run check:architecture`: passed.
- Deliberate direct `pg` import in `src/server.ts`: architecture check failed as expected, then the import was removed.
- Neon migrations: shared and enterprise production branches up-to-date; `stockroom_app` configured with `NOBYPASSRLS`.
- Local Vitest: 25 tests passed and 27 were skipped; 7 suites could not connect through the sandbox's Neon/Hyperdrive proxy and reported `proxy request failed`. This is an environment socket restriction, not an assertion failure.
- Local Worker HTTP smoke test was blocked by the sandbox's `Request.cf` metadata socket restriction. The deployed HTTP smoke test passed.

## Manual client evidence

- `claude.png` shows the live `get_sales_summary` widget with the authenticated company context.
- `claude1.png` and `claude2.png` show the live `list_orders` widget, the authenticated company, and rejection of both `org_id` and `user_id` tenant overrides.
- `chatgpt.png` shows the live sales widget and authenticated company context.
- `chatgpt1.png` and `chatgpt2.png` show the live orders widget, authenticated settings, and rejection of the attempted tenant override.
- The screenshots prove the five manual security/read-only checks were exercised in both clients. The empty sales and orders state is a data-fixture limitation, so the order check is recorded as partial rather than a fabricated successful-data result.

## Observability evidence

The Worker emits JSON `mcp.request`, `span.start` and `span.end` records without tokens, connection strings, raw arguments or full personal data. `OBSERVABILITY.md` documents the Cloudflare Logs, Traces and Metrics investigation path. `ARCHITECTURE.md` and `scripts/check-architecture.sh` document and enforce the lexical boundaries.

The Cloudflare account is on the Workers Free plan, where the Traces view is not available. `obs_ss.png` therefore records the live Worker Observability Events/Logs view after MCP calls; no trace screenshot is claimed.

## Remaining evidence before the Step 17 checklist is 100% complete

- `evals/results.md` still contains the “Not run” template for the 30-prompt automated and manual eval runs; it must be populated with actual pass/fail counts and notes.
- The attached screenshots show widgets and tenant-override refusal, but do not show a Cloudflare Logs/Traces live trace. Add a cropped trace/log screenshot after triggering a tool call.
- The five-check manual evidence is useful and valid, but it does not replace the README requirement for all 30 prompts in both clients unless the complete manual pass is recorded in `evals/results.md`.

## Reflection

What I learned: Workers-runtime tests, model-choice evals, structured logs, traces and architecture gates catch different classes of MCP regressions.

What was hard and how I got past it: Separate Step 17 Cloudflare resources and production Neon credentials needed careful setup; I validated each binding and recorded the local proxy limitation instead of hiding it.

What I will learn next on my own: I will compare the 30-prompt eval results across Claude and ChatGPT and tune any overlapping tool descriptions before the next release.
