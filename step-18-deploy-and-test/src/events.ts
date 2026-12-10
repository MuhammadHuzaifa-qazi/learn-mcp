import { z } from "zod";
import { createTenantRouter } from "./tenant-router";
import { getUserStateStub, type EventSubscription } from "./user-state";
import type { TenantContext } from "./tenant";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export interface EventOccurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

export interface EventQueueMessage {
  orgId: string;
  eventId: string;
  eventName: EventName;
  requestId: string;
}

export interface PendingEvent {
  eventId: string;
  eventName: EventName;
  timestamp: string;
  payload: Record<string, unknown>;
  cursor: string;
}

const eventNameSchema = z.enum(EVENT_NAMES);
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
const MAX_POLL_EVENTS = 50;

type JsonRecord = Record<string, unknown>;
type JsonRpcRequest = {
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
};

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function paramsOf(request: JsonRpcRequest): JsonRecord {
  return asRecord(request.params) ?? {};
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
    },
  });
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(id: JsonRpcRequest["id"], code: number, message: string): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function hasEventsCapability(request: JsonRpcRequest): boolean {
  const meta = asRecord(paramsOf(request)._meta);
  const clientCapabilities = asRecord(meta?.[CLIENT_CAPABILITIES_META]);
  const extensions = asRecord(clientCapabilities?.extensions);
  return Boolean(extensions?.[EVENTS_EXTENSION]);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/[\[\]]/g, "");
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host === "metadata.google.internal" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
    return false;
  }
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function validateWebhookUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Webhook URL must be a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URL must use HTTPS.");
  }
  if (parsed.username || parsed.password || isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("Webhook URL must be a public HTTPS host without embedded credentials.");
  }
  return parsed.toString();
}

export function eventDefinitions(): JsonRecord[] {
  return [
    {
      name: "order.created",
      description: "A new order was committed for the signed-in company.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: {
        type: "object",
        properties: {
          orderId: { type: "string" },
          total: { type: "number" },
          customerName: { type: "string" },
          orgId: { type: "string" },
          userId: { type: "string" },
          requestId: { type: "string" },
        },
        required: ["orderId", "total", "customerName", "orgId", "userId", "requestId"],
        additionalProperties: false,
      },
      delivery: ["poll", "webhook"],
    },
    {
      name: "sales.threshold_reached",
      description: "Monthly paid-and-shipped revenue crossed the company's configured threshold.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: {
        type: "object",
        properties: {
          month: { type: "string" },
          total: { type: "number" },
          threshold: { type: "number" },
          orgId: { type: "string" },
          userId: { type: "string" },
          requestId: { type: "string" },
        },
        required: ["month", "total", "threshold", "orgId", "userId", "requestId"],
        additionalProperties: false,
      },
      delivery: ["poll", "webhook"],
    },
  ];
}

export async function appendEvent(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  event: { orgId: string; eventName: EventName; payload: Record<string, unknown> },
): Promise<PendingEvent> {
  const eventId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const result = (await client.query(
    `INSERT INTO public.event_outbox (org_id, event_id, event_name, occurred_at, payload)
     VALUES ($1, $2, $3, $4::timestamptz, $5::jsonb)
     RETURNING sequence_id`,
    [event.orgId, eventId, event.eventName, timestamp, JSON.stringify(event.payload)],
  )) as { rows?: Array<{ sequence_id: string | number }> };
  const cursor = String(result.rows?.[0]?.sequence_id ?? "");
  if (!cursor) throw new Error("Event outbox did not return a cursor.");
  return { eventId, eventName: event.eventName, timestamp, payload: event.payload, cursor };
}

export async function listRecentEvents(
  env: Env,
  ctx: TenantContext,
  input: { name?: EventName; cursor?: string; limit: number },
): Promise<{ events: EventOccurrence[]; nextCursor: string | null }> {
  const router = createTenantRouter(env, ctx);
  const cursor = input.cursor ? Number(input.cursor) : 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("cursor must be a non-negative event cursor.");
  return router.run(async (client) => {
    const result = await client.query<{
      sequence_id: string;
      event_id: string;
      event_name: EventName;
      occurred_at: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT sequence_id, event_id, event_name, occurred_at, payload
       FROM public.event_outbox
       WHERE org_id = $1 AND sequence_id > $2
         AND ($3::text IS NULL OR event_name = $3::text)
       ORDER BY sequence_id ASC LIMIT $4`,
      [ctx.orgId, cursor, input.name ?? null, Math.min(input.limit + 1, MAX_POLL_EVENTS + 1)],
    );
    const rows = result.rows;
    const hasMore = rows.length > input.limit;
    const visible = hasMore ? rows.slice(0, input.limit) : rows;
    return {
      events: visible.map((row) => ({
        eventId: row.event_id,
        name: row.event_name,
        timestamp: new Date(row.occurred_at).toISOString(),
        data: row.payload,
        cursor: String(row.sequence_id),
      })),
      nextCursor: hasMore && visible.length > 0 ? String(visible[visible.length - 1]!.sequence_id) : null,
    };
  });
}

export async function enqueueEvents(
  queue: Queue<EventQueueMessage>,
  events: PendingEvent[],
  ctx: Pick<TenantContext, "orgId" | "requestId">,
): Promise<void> {
  if (events.length === 0) return;
  await queue.sendBatch(
    events.map((event) => ({
      body: {
        orgId: ctx.orgId,
        eventId: event.eventId,
        eventName: event.eventName,
        requestId: ctx.requestId,
      },
    })),
  );
}

export async function subscribeUserToEvent(
  env: Env,
  ctx: TenantContext,
  eventName: EventName,
  webhookUrl: string | null,
): Promise<EventSubscription> {
  if (!hasEventsCapability({ params: { _meta: { [CLIENT_CAPABILITIES_META]: { extensions: { [EVENTS_EXTENSION]: {} } } } } })) {
    throw new Error("The client must explicitly advertise io.modelcontextprotocol/events.");
  }
  return getUserStateStub(env, ctx).upsertEventSubscription({ eventName, webhookUrl });
}

export async function handleEventsRequest(
  request: Request,
  env: Env,
  ctx: TenantContext,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const body = (await request.clone().json().catch(() => null)) as JsonRpcRequest | null;
  if (!body || typeof body.method !== "string") return null;
  if (body.method === "server/discover") return null;
  const methods = new Set(["events/list", "events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);
  if (!methods.has(body.method)) return null;
  if (!hasEventsCapability(body)) return rpcError(body.id, -32001, "Client has not advertised MCP Events support.");

  if (body.method === "events/list") return rpcResult(body.id, { events: eventDefinitions() });
  const params = paramsOf(body);
  const parsedName = eventNameSchema.safeParse(params.name);
  if (!parsedName.success) return rpcError(body.id, -32602, "name must be order.created or sales.threshold_reached.");

  if (body.method === "events/poll") {
    try {
      const result = await listRecentEvents(env, ctx, {
        name: parsedName.data,
        cursor: typeof params.cursor === "string" ? params.cursor : undefined,
        limit: typeof params.limit === "number" && Number.isInteger(params.limit) ? Math.max(1, Math.min(MAX_POLL_EVENTS, params.limit)) : 20,
      });
      return rpcResult(body.id, { events: result.events, cursor: result.nextCursor, truncated: false });
    } catch (error) {
      return rpcError(body.id, -32602, error instanceof Error ? error.message : "Could not poll events.");
    }
  }

  if (body.method === "events/stream") {
    return rpcError(body.id, -32601, "Push streaming is not available on this stateless Worker; use poll or webhook delivery.");
  }

  const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : `${ctx.orgId}:${ctx.userId}:${parsedName.data}`;
  if (body.method === "events/unsubscribe") {
    await getUserStateStub(env, ctx).removeEventSubscription(subscriptionId);
    return rpcResult(body.id, { subscriptionId });
  }

  const delivery = asRecord(params.delivery);
  const mode = delivery?.mode ?? params.mode;
  if (mode !== "webhook") return rpcError(body.id, -32602, "events/subscribe requires delivery.mode=webhook.");
  const rawUrl = delivery?.url ?? params.url;
  if (typeof rawUrl !== "string") return rpcError(body.id, -32602, "A webhook URL is required.");
  try {
    const webhookUrl = validateWebhookUrl(rawUrl);
    const subscription = await getUserStateStub(env, ctx).upsertEventSubscription({ eventName: parsedName.data, webhookUrl, subscriptionId });
    return rpcResult(body.id, { subscriptionId: subscription.subscriptionId, expiresAt: subscription.expiresAt, delivery: { mode: "webhook" } });
  } catch (error) {
    return rpcError(body.id, -32602, error instanceof Error ? error.message : "Could not create subscription.");
  }
}

export async function handleEventQueueBatch(
  batch: MessageBatch<EventQueueMessage>,
  env: Env,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      const payload = await loadEventById(env, message.body);
      if (!payload) {
        message.ack();
        continue;
      }
      const members = await env.DB.prepare(
        `SELECT m."userId" AS user_id
         FROM "member" m
         INNER JOIN "organization" o ON o."id" = m."organizationId"
         LEFT JOIN "tenants" t ON t."org_id" = o."id"
         WHERE o."id" = ? AND COALESCE(t."status", 'active') = 'active'`,
      ).bind(message.body.orgId).all<{ user_id: string }>();
      for (const member of members.results ?? []) {
        const stub = getUserStateStub(env, { orgId: message.body.orgId, userId: member.user_id });
        const subscriptions = await stub.listEventSubscriptions();
        for (const subscription of subscriptions) {
          if (subscription.eventName !== message.body.eventName || !subscription.webhookUrl) continue;
          if (!(await stub.claimEventDelivery(subscription.subscriptionId, payload.eventId))) continue;
          try {
            const response = await fetch(subscription.webhookUrl, {
              method: "POST",
              redirect: "manual",
              headers: { "content-type": "application/json", "x-mcp-event-id": payload.eventId },
              body: JSON.stringify(payload),
            });
            if (!response.ok || response.status >= 300) throw new Error(`Webhook returned HTTP ${response.status}.`);
          } catch (error) {
            // Keep the outbox event retryable when delivery fails after the
            // queue has accepted it; only a successful response is deduped.
            await stub.releaseEventDelivery(subscription.subscriptionId, payload.eventId);
            throw error;
          }
        }
      }
      message.ack();
    } catch {
      message.retry();
    }
  }
}

async function loadEventById(env: Env, message: EventQueueMessage): Promise<EventOccurrence | null> {
  const directory = await env.DB.prepare(
    `SELECT tier, database_binding FROM "tenants" WHERE org_id = ? AND status = 'active' LIMIT 1`,
  ).bind(message.orgId).first<{ tier: "shared" | "enterprise"; database_binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE" }>();
  if (!directory) return null;
  const router = createTenantRouter(env, { orgId: message.orgId, tier: directory.tier, databaseBinding: directory.database_binding });
  return router.run(async (client) => {
    const result = await client.query<{
      event_id: string; event_name: EventName; occurred_at: string; payload: Record<string, unknown>; sequence_id: string;
    }>(`SELECT event_id, event_name, occurred_at, payload, sequence_id FROM public.event_outbox WHERE org_id = $1 AND event_id = $2 LIMIT 1`, [message.orgId, message.eventId]);
    const row = result.rows[0];
    return row ? { eventId: row.event_id, name: row.event_name, timestamp: new Date(row.occurred_at).toISOString(), data: row.payload, cursor: row.sequence_id } : null;
  });
}
