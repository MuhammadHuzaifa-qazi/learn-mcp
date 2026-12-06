import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEDICATED_ENTERPRISE_DB_NAME,
  isPlaceholderPostgresUrl,
  withPgClient,
} from "../../src/db/client";
import {
  ensureDatabaseExists,
  migrateAllTenantDatabases,
  seedCompanyFromDemo,
  type SqlMigrationInput,
} from "../../src/db/migrate";
import { upsertTenantDirectoryEntry } from "../../src/tenant-router";
import {
  budgetWidgetRows,
  MAX_WIDGET_PAYLOAD_CHARS,
  ORDER_FORM_RESOURCE_URI,
  ORDERS_TABLE_RESOURCE_URI,
  SALES_CHART_RESOURCE_URI,
} from "../../src/widgets";

interface TestEnv extends Env {
  TEST_CONNECTOR_PASSWORD: string;
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
}

interface ConnectedSession {
  accessToken: string;
  userId: string;
  orgId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const codeVerifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  return {
    codeVerifier,
    codeChallenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const rawList =
    setCookies.length > 0
      ? setCookies
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  return rawList
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

function mergeCookies(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const source of [existing, incoming]) {
    if (!source) continue;
    for (const pair of source.split(";")) {
      const trimmed = pair.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed);
    }
  }
  return Array.from(map.values()).join("; ");
}

function decodeJwtPayload(jwtToken: string): Record<string, unknown> {
  const parts = jwtToken.split(".");
  const raw = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
  const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function authorizeUser(options: {
  name: string;
  email: string;
  password: string;
}): Promise<ConnectedSession> {
  const redirectUri = "http://127.0.0.1:54321/oauth/callback";
  const registerRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest Step 09 MCP Apps Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(registerRes.status).toBe(201);
  const { client_id: clientId } = (await registerRes.json()) as {
    client_id: string;
  };

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:access");
  authorizeUrl.searchParams.set("state", "state_vitest_step09");
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authorizeRes = await exports.default.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: { host: "localhost" },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  let cookieHeader = extractCookieHeader(authorizeRes);
  const loginRedirect = new URL(
    authorizeRes.headers.get("location")!,
    "http://localhost",
  );

  const signRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        name: options.name,
        email: options.email,
        password: options.password,
        oauth_query: loginRedirect.search.slice(1),
      }),
    }),
  );
  expect(signRes.status).toBe(200);
  cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(signRes));
  const signJson = (await signRes.json()) as { url?: string };
  let nextUrl = signJson.url
    ? new URL(signJson.url, "http://localhost")
    : authorizeUrl;

  if (!nextUrl.pathname.startsWith("/consent")) {
    const stepRes = await exports.default.fetch(
      new Request(nextUrl.toString(), {
        method: "GET",
        headers: { host: "localhost", cookie: cookieHeader },
        redirect: "manual",
      }),
    );
    cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(stepRes));
    if (stepRes.headers.get("location")) {
      nextUrl = new URL(stepRes.headers.get("location")!, "http://localhost");
    }
  }

  let callbackLocation = "";
  if (nextUrl.pathname.startsWith("/consent")) {
    const consentQuery = nextUrl.search.slice(1);
    const consentRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: cookieHeader,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: consentQuery,
        }),
      }),
    );
    expect(consentRes.status).toBe(200);
    const consentBody = (await consentRes.json()) as {
      redirect_uri?: string;
      url?: string;
    };
    callbackLocation = consentBody.redirect_uri ?? consentBody.url ?? "";
  } else {
    callbackLocation = nextUrl.toString();
  }

  const cbUrl = new URL(callbackLocation);
  const code = cbUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code: code!,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    resource: "http://localhost/mcp",
  });

  const tokenRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: tokenForm.toString(),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenJson.access_token);
  return {
    accessToken: tokenJson.access_token,
    userId: String(claims.sub ?? ""),
    orgId: String(claims.org_id ?? ""),
  };
}

async function parseJsonRpcResponse(res: Response): Promise<{
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}> {
  const ct = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    return JSON.parse(last!) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }
  return JSON.parse(raw) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function sendMcpRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
  );
  expect(res.status).toBe(200);
  return parseJsonRpcResponse(res);
}

describe("Step 09: Generative UI with MCP Apps (React widgets, tool links & tenant isolation)", () => {
  const testEnv = env as unknown as TestEnv;
  const hasRealNeonDb =
    Boolean(testEnv.DATABASE_URL) &&
    !isPlaceholderPostgresUrl(testEnv.DATABASE_URL);

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    if (hasRealNeonDb && testEnv.DATABASE_URL) {
      const entUrl = testEnv.ENTERPRISE_DATABASE_URL!;
      await ensureDatabaseExists(
        testEnv.DATABASE_URL,
        DEDICATED_ENTERPRISE_DB_NAME,
      );
      await migrateAllTenantDatabases(
        [
          {
            label: "shared",
            binding: "HYPERDRIVE",
            ownerConnectionString: testEnv.DATABASE_URL,
          },
          {
            label: "enterprise",
            binding: "HYPERDRIVE_ENTERPRISE",
            ownerConnectionString: entUrl,
          },
        ],
        testEnv.TEST_NEON_MIGRATIONS,
        testEnv.TEST_CONNECTOR_PASSWORD,
      );
    }
  });

  it("budgets large widget row arrays strictly below the 130 KB host payload ceiling", () => {
    const hugeRows = Array.from({ length: 600 }, (_, idx) => ({
      orderId: `ORD-LARGE-${idx}`,
      customerName: `Distributor Account ${idx}`,
      notes: "x".repeat(450),
    }));
    expect(JSON.stringify(hugeRows).length).toBeGreaterThan(
      MAX_WIDGET_PAYLOAD_CHARS,
    );

    const budgeted = budgetWidgetRows(hugeRows, MAX_WIDGET_PAYLOAD_CHARS);
    expect(JSON.stringify(budgeted.items).length).toBeLessThanOrEqual(
      MAX_WIDGET_PAYLOAD_CHARS,
    );
    expect(budgeted.items.length).toBeGreaterThan(0);
    expect(budgeted.truncatedCount).toBe(
      hugeRows.length - budgeted.items.length,
    );
  });

  it("registers self-contained ui:// React widget resources and links tools with portable _meta.ui metadata", async () => {
    const session = await authorizeUser({
      name: "Widget Inspector",
      email: `widget-inspector-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
      password: "Password123!Safe",
    });

    // 1. Verify resources/list advertises all three ui:// MCP Apps resources.
    const listResourcesRpc = await sendMcpRpc(
      session.accessToken,
      "resources/list",
    );
    const resources = (listResourcesRpc.result?.resources ?? []) as Array<{
      uri: string;
      name: string;
      mimeType?: string;
    }>;

    for (const expectedUri of [
      ORDERS_TABLE_RESOURCE_URI,
      SALES_CHART_RESOURCE_URI,
      ORDER_FORM_RESOURCE_URI,
    ]) {
      const entry = resources.find((r) => r.uri === expectedUri);
      expect(entry, `Missing UI resource ${expectedUri}`).toBeDefined();
      expect(entry?.mimeType).toBe(RESOURCE_MIME_TYPE);
    }

    // 2. Verify resources/read serves self-contained HTML with light/dark theme support and zero external CDN tags.
    for (const expectedUri of [
      ORDERS_TABLE_RESOURCE_URI,
      SALES_CHART_RESOURCE_URI,
      ORDER_FORM_RESOURCE_URI,
    ]) {
      const readRpc = await sendMcpRpc(session.accessToken, "resources/read", {
        uri: expectedUri,
      });
      const contents = (readRpc.result?.contents ?? []) as Array<{
        uri: string;
        mimeType?: string;
        text?: string;
        _meta?: {
          ui?: {
            csp?: {
              connectDomains?: string[];
              resourceDomains?: string[];
              baseUriDomains?: string[];
            };
          };
        };
      }>;
      expect(contents).toHaveLength(1);
      const html = contents[0]?.text ?? "";
      expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(html.toLowerCase()).toContain("<!doctype html>");
      expect(html).toContain('name="color-scheme" content="light dark"');
      expect(html).not.toMatch(/<\s*script[^>]+src\s*=\s*["']https?:/i);
      expect(html).not.toContain("window.openai");
      expect(contents[0]?._meta?.ui?.csp).toEqual({
        connectDomains: [],
        resourceDomains: [],
        baseUriDomains: [],
      });
    }

    // 3. Verify tools/list links list_orders, get_sales_summary, and open_order_form to their ui:// widgets.
    const listToolsRpc = await sendMcpRpc(session.accessToken, "tools/list");
    const tools = (listToolsRpc.result?.tools ?? []) as Array<{
      name: string;
      description?: string;
      inputSchema?: { properties?: Record<string, unknown> };
      annotations?: { readOnlyHint?: boolean };
      _meta?: {
        ui?: { resourceUri?: string };
        "ui/resourceUri"?: string;
      };
    }>;

    const expectedLinks: Array<[string, string]> = [
      ["list_orders", ORDERS_TABLE_RESOURCE_URI],
      ["get_sales_summary", SALES_CHART_RESOURCE_URI],
      ["open_order_form", ORDER_FORM_RESOURCE_URI],
    ];

    for (const [toolName, expectedUri] of expectedLinks) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool, `Expected tool ${toolName}`).toBeDefined();
      expect(tool?._meta?.ui?.resourceUri).toBe(expectedUri);
      expect(tool?._meta?.["ui/resourceUri"]).toBe(expectedUri);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }

    // Confirm zero tools accept org_id / user_id in input schemas.
    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propNames).not.toContain("org_id");
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("user_id");
      expect(propNames).not.toContain("userId");
    }
  });

  it.skipIf(!hasRealNeonDb)(
    "enforces strict tenant isolation across OrdersTable, SalesChart, OrderForm, and create_order widget callbacks",
    async () => {
      const alpha = await authorizeUser({
        name: "Alpha Sales Lead",
        email: `alpha-ui-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
        password: "Password123!Safe",
      });
      const beta = await authorizeUser({
        name: "Beta Enterprise Lead",
        email: `beta-ui-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
        password: "Password123!Safe",
      });

      // Route Beta to the enterprise database (`USD`) and keep Alpha on shared (`PKR`).
      await upsertTenantDirectoryEntry(testEnv.DB, {
        orgId: beta.orgId,
        tier: "enterprise",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      });

      await withPgClient(testEnv.DATABASE_URL!, (client) =>
        seedCompanyFromDemo(client, alpha.orgId, {
          currency: "PKR",
          fiscalYearStart: "July",
          salesThreshold: 100_000,
        }),
      );
      await withPgClient(testEnv.ENTERPRISE_DATABASE_URL!, (client) =>
        seedCompanyFromDemo(client, beta.orgId, {
          currency: "USD",
          fiscalYearStart: "January",
          salesThreshold: 250_000,
        }),
      );

      // 1. OrderForm bootstrap (`open_order_form`) returns company-scoped catalog + currency + text fallback.
      const alphaFormRpc = await sendMcpRpc(alpha.accessToken, "tools/call", {
        name: "open_order_form",
        arguments: { defaultStatus: "paid" },
      });
      const alphaForm = alphaFormRpc.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          organizationId: string;
          currency: string;
          customers: Array<{ customerId: string }>;
          products: Array<{ productId: string; sku: string }>;
        };
      };
      expect(alphaForm.content[0]?.text).toContain("PKR");
      expect(alphaForm.structuredContent.organizationId).toBe(alpha.orgId);
      expect(alphaForm.structuredContent.currency).toBe("PKR");
      expect(alphaForm.structuredContent.customers.length).toBeGreaterThan(0);
      expect(alphaForm.structuredContent.products.length).toBeGreaterThan(0);

      // 2. Simulate OrderForm widget submitting `create_order` via `app.callServerTool` for Alpha.
      const alphaOrderId = `ORD-UI-ALPHA-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      const createRpc = await sendMcpRpc(alpha.accessToken, "tools/call", {
        name: "create_order",
        arguments: {
          customerId: alphaForm.structuredContent.customers[0]!.customerId,
          orderId: alphaOrderId,
          status: "paid",
          items: [
            {
              productId: alphaForm.structuredContent.products[0]!.sku,
              quantity: 3,
            },
          ],
        },
      });
      const createdResult = createRpc.result as {
        isError?: boolean;
        structuredContent: { organizationId: string; orderId: string };
      };
      expect(createdResult.isError).toBeUndefined();
      expect(createdResult.structuredContent.organizationId).toBe(alpha.orgId);
      expect(createdResult.structuredContent.orderId).toBe(alphaOrderId);

      // 3. Beta's OrdersTable (`list_orders`) and SalesChart (`get_sales_summary`) never see Alpha's order.
      const betaOrdersRpc = await sendMcpRpc(beta.accessToken, "tools/call", {
        name: "list_orders",
        arguments: { limit: 25 },
      });
      const betaOrders = betaOrdersRpc.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          organizationId: string;
          currency: string;
          orders: Array<{ orderId: string }>;
        };
      };
      expect(betaOrders.structuredContent.organizationId).toBe(beta.orgId);
      expect(betaOrders.structuredContent.currency).toBe("USD");
      expect(
        betaOrders.structuredContent.orders.some(
          (o) => o.orderId === alphaOrderId,
        ),
      ).toBe(false);
      expect(betaOrders.content[0]?.text).not.toContain(alphaOrderId);

      const betaChartRpc = await sendMcpRpc(beta.accessToken, "tools/call", {
        name: "get_sales_summary",
        arguments: { groupBy: "month" },
      });
      const betaChart = betaChartRpc.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          organizationId: string;
          currency: string;
          rowCount: number;
        };
      };
      expect(betaChart.structuredContent.organizationId).toBe(beta.orgId);
      expect(betaChart.structuredContent.currency).toBe("USD");
      expect(betaChart.structuredContent.rowCount).toBeGreaterThan(0);
      expect(betaChart.content[0]?.text.length).toBeGreaterThan(0);

      // 4. Forged `org_id` argument from a modified widget is rejected at `/mcp` before execution.
      const forgedRpc = await sendMcpRpc(beta.accessToken, "tools/call", {
        name: "list_orders",
        arguments: { org_id: alpha.orgId },
      });
      expect((forgedRpc.result as { isError?: boolean })?.isError).toBe(true);
    },
  );
});
