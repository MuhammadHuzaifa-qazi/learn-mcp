# Observability runbook

The Worker has Workers Logs and tracing enabled in `cloudflare.config.ts`. Each MCP request emits a JSON `mcp.request` record with a request ID, method, tool name, tenant/user identifiers, status and duration. Database, queue and workflow boundaries use `span.start`/`span.end` records with the same trace ID.

## When a customer reports a failure

1. Open Cloudflare Dashboard → Workers & Pages → `learn-mcp-step-20` → Logs.
2. Search for the request ID or `event:mcp.request` and filter by `tool`, `orgId` and `status`.
3. Follow the matching `traceId` through `span.start` and `span.end`. A slow `db.*` span points to Neon/Hyperdrive; a queue or workflow span points to the asynchronous handler.
4. Check Workers Traces for the request timeline and Metrics for request count, errors and CPU time.
5. Reproduce with the same read-only eval prompt. Never paste access tokens, full arguments, customer notes or connection strings into a log query or issue.

The local fallback is the JSON emitted by `cf dev`; CI proves the test and architecture gates, while the live dashboard proves production telemetry.

