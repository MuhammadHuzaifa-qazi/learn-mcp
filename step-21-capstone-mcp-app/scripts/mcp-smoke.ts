import assert from "node:assert/strict";

const mcp = new URL(process.argv[2] ?? process.env.INVENTORY_MCP_URL ?? "http://localhost:8787/mcp");
assert.equal(mcp.pathname, "/mcp", "Use the /mcp endpoint.");
const challenge = await fetch(mcp, { headers: { accept: "text/event-stream" } });
assert.equal(challenge.status, 401);
assert.match(challenge.headers.get("www-authenticate") ?? "", /resource_metadata=/);
const discovery = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", mcp));
assert.equal(discovery.status, 200);
const metadata = await discovery.json() as { resource?: string; authorization_servers?: string[] };
assert.equal(metadata.resource, mcp.href);
assert.ok(metadata.authorization_servers?.length);
const auth = await fetch(new URL("/.well-known/oauth-authorization-server", mcp));
assert.equal(auth.status, 200);
console.log("OAuth challenge, protected-resource metadata and authorization discovery passed.");

const token = process.env.INVENTORY_SMOKE_TOKEN;
if (token) {
  async function request(method: string, params: { name?: string; uri?: string; arguments?: object } = {}) {
    const name = params.name ?? params.uri;
    const response = await fetch(mcp, {
      method: "POST",
      headers: {
        "authorization": "Bearer " + token,
        "accept": "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(name ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      } }),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split(/\r?\n/).filter((line) => line.startsWith("data:")).at(-1)?.slice(5)
      : body;
    assert.ok(data, "Expected a JSON-RPC response");
    const payload = JSON.parse(data);
    assert.ok(payload.result && !payload.error && !payload.result.isError, method + " failed");
    return payload.result;
  }

  const listing = await request("tools/list");
  for (const name of ["get_stock", "open_reorder_form", "get_purchase_order", "get_inventory_dashboard"]) {
    assert.ok(listing.tools.some((tool: { name: string }) => tool.name === name), "Missing tool " + name);
  }
  const stock = await request("tools/call", { name: "get_stock", arguments: { sku: "SKU-001" } });
  assert.ok(Array.isArray(stock.structuredContent?.rows), "Stock tool did not return its structured rows.");
  const widget = await request("resources/read", { uri: "ui://widgets/stock-table.html" });
  assert.match(widget.contents?.[0]?.mimeType, /text\/html/);
  console.log("Authenticated tool list, Neon stock query and stock widget read passed.");
}
