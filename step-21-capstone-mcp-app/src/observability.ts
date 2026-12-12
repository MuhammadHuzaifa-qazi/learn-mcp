import { tracing } from "cloudflare:workers";

type Fields = Record<string, string | number | boolean | undefined>;

function log(event: string, fields: Fields): void {
  console.log(JSON.stringify({ event, timestamp: new Date().toISOString(), ...fields }));
}

export function startSpan(name: string, requestId: string, attributes: Fields = {}) {
  const span = tracing.startSpan(name);
  span.setAttributes({ "inventory.request_id": requestId, ...attributes });
  const { traceId, spanId } = span.spanContext();
  const started = performance.now();
  return {
    end(status: "ok" | "error" = "ok", extra: Fields = {}) {
      span.setAttributes(extra).setStatus({ code: status }).end();
      log(name, { requestId, traceId, spanId, status, durationMs: Math.round(performance.now() - started), ...attributes, ...extra });
    },
  };
}

export function observeMcpRequest(fields: Fields): void {
  log("mcp.http", fields);
}
