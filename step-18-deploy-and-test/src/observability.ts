export type SpanAttributes = Record<string, string | number | boolean | undefined>;

type SpanRecord = {
  traceId: string;
  spanId: string;
  name: string;
  startTime: string;
  attributes: SpanAttributes;
};

function safeAttributes(attributes: SpanAttributes): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(attributes).filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined),
  );
}

export function logStructured(event: string, fields: SpanAttributes): void {
  console.log(JSON.stringify({ event, timestamp: new Date().toISOString(), ...safeAttributes(fields) }));
}

export function startSpan(name: string, traceId: string, attributes: SpanAttributes = {}): {
  end(status?: "ok" | "error", extra?: SpanAttributes): void;
} {
  const span: SpanRecord = {
    traceId,
    spanId: crypto.randomUUID(),
    name,
    startTime: new Date().toISOString(),
    attributes: safeAttributes(attributes),
  };
  logStructured("span.start", { traceId: span.traceId, spanId: span.spanId, name: span.name, startTime: span.startTime, ...span.attributes });
  const started = performance.now();
  return {
    end(status = "ok", extra = {}) {
      logStructured("span.end", {
        traceId: span.traceId,
        spanId: span.spanId,
        name: span.name,
        startTime: span.startTime,
        ...span.attributes,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        status,
        ...safeAttributes(extra),
      });
    },
  };
}

export function observeMcpRequest(fields: {
  requestId: string;
  method: string;
  tool?: string;
  orgId?: string;
  userId?: string;
  status: number;
  durationMs: number;
  errorType?: string;
}): void {
  logStructured("mcp.request", fields);
}
