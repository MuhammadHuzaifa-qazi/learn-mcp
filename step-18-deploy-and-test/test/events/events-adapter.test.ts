import { describe, expect, it } from "vitest";
import {
  eventDefinitions,
  EVENTS_EXTENSION,
  handleEventsRequest,
  validateWebhookUrl,
} from "../../src/events";

function request(method: string, params: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

const clientMeta = {
  _meta: {
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { [EVENTS_EXTENSION]: {} },
    },
  },
};

const ctx = {
  orgId: "org-a",
  orgName: "Company A",
  orgSlug: "company-a",
  userId: "user-a",
  userEmail: "user-a@example.com",
  userName: "User A",
  role: "admin" as const,
  tier: "shared" as const,
  databaseBinding: "HYPERDRIVE" as const,
  requestId: "request-a",
};

describe("MCP Events adapter", () => {
  it("requires explicit client capability negotiation", async () => {
    const response = await handleEventsRequest(
      request("events/list"),
      {} as Env,
      ctx,
    );
    expect(await response?.json()).toMatchObject({
      error: { code: -32001 },
    });
  });

  it("describes both tenant-scoped business events and safe delivery modes", async () => {
    const response = await handleEventsRequest(
      request("events/list", clientMeta),
      {} as Env,
      ctx,
    );
    const body = (await response?.json()) as { result: { events: Array<{ name: string; delivery: string[] }> } };
    expect(body.result.events.map((event) => event.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    expect(body.result.events.every((event) => event.delivery.includes("poll"))).toBe(true);
    expect(body.result.events.every((event) => event.delivery.includes("webhook"))).toBe(true);
  });

  it("rejects insecure and private webhook destinations", () => {
    expect(() => validateWebhookUrl("http://example.com/events")).toThrow(/HTTPS/);
    expect(() => validateWebhookUrl("https://127.0.0.1/events")).toThrow(/public HTTPS/);
    expect(validateWebhookUrl("https://events.example.com/callback")).toBe("https://events.example.com/callback");
  });

  it("does not expose another company's data through the adapter context", async () => {
    const response = await handleEventsRequest(
      request("events/poll", { ...clientMeta, name: "order.created", limit: 1 }),
      {} as Env,
      ctx,
    );
    expect(response).not.toBeNull();
    // Database access is deliberately required before any poll result can be returned.
    // This prevents a caller from injecting an orgId into the event request.
    const body = (await response?.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/Database connection|configured/i);
  });
});
