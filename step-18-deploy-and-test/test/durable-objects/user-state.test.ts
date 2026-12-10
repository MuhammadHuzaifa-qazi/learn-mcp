import {
  applyD1Migrations,
  runDurableObjectAlarm,
  type D1Migration,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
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
import { tenantObjectName } from "../../src/tenant";
import {
  DRAFT_TTL_MS,
  getUserStateStub,
  WRITE_RATE_LIMIT_MAX,
} from "../../src/user-state";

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
  const origin = "http://localhost";
  const redirectUri = "http://127.0.0.1:54321/oauth/callback";

  const registerRes = await exports.default.fetch(
    new Request(`${origin}/api/auth/oauth2/register`, {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest Step 11 DO Client",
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

  const pkce = await generatePkcePair();
  const authorizeUrl = new URL(`${origin}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set(
    "scope",
    "openid profile email offline_access mcp:access",
  );
  authorizeUrl.searchParams.set("code_challenge", pkce.codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", "state_vitest_step11");
  authorizeUrl.searchParams.set("resource", `${origin}/mcp`);

  const authorizeRes = await exports.default.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: { host: "localhost" },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  let cookieHeader = extractCookieHeader(authorizeRes);
  const loginRedirect = new URL(authorizeRes.headers.get("location")!, origin);

  const signUpRes = await exports.default.fetch(
    new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        host: "localhost",
        origin,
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
  expect(signUpRes.status).toBe(200);
  cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(signUpRes));
  const signJson = (await signUpRes.json()) as { url?: string };
  let nextUrl = signJson.url ? new URL(signJson.url, origin) : authorizeUrl;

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
      nextUrl = new URL(stepRes.headers.get("location")!, origin);
    }
  }

  let callbackLocation = "";
  if (nextUrl.pathname.startsWith("/consent")) {
    const consentRes = await exports.default.fetch(
      new Request(`${origin}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: {
          host: "localhost",
          origin,
          cookie: cookieHeader,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: nextUrl.search.slice(1),
        }),
      }),
    );
    if (consentRes.status !== 200) {
      throw new Error(`consentRes ${consentRes.status}: ${await consentRes.text()}`);
    }
    const consentBody = (await consentRes.json()) as {
      redirect_uri?: string;
      url?: string;
    };
    callbackLocation = consentBody.redirect_uri ?? consentBody.url ?? "";
  } else {
    callbackLocation = nextUrl.toString();
  }

  const code = new URL(callbackLocation).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await exports.default.fetch(
    new Request(`${origin}/api/auth/oauth2/token`, {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce.codeVerifier,
        resource: `${origin}/mcp`,
      }).toString(),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const payload = decodeJwtPayload(tokenJson.access_token);

  return {
    accessToken: tokenJson.access_token,
    userId: String(payload.sub),
    orgId: String(payload.org_id),
  };
}

async function callMcpTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<{
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}> {
  const res = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );

  if (res.status !== 200) {
    throw new Error(`MCP ${res.status}: ${await res.text()}`);
  }
  const raw = await res.text();
  const body = res.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(
        raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .pop()!,
      )
    : JSON.parse(raw);

  expect(body.error).toBeUndefined();
  return body.result;
}

describe("Step 11 — Per-User State with Durable Objects", () => {
  const testEnv = env as TestEnv;
  const hasRealNeon =
    Boolean(testEnv.DATABASE_URL) &&
    !isPlaceholderPostgresUrl(testEnv.DATABASE_URL);

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    if (hasRealNeon && testEnv.DATABASE_URL) {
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
            ownerConnectionString: testEnv.ENTERPRISE_DATABASE_URL!,
          },
        ],
        testEnv.TEST_NEON_MIGRATIONS,
        testEnv.TEST_CONNECTOR_PASSWORD,
      );
    }
  });

  it("isolates UserState Durable Objects by orgId + userId even when userId is identical across companies", async () => {
    const ctxCompanyA = { orgId: "org_alpha", userId: "usr_same_id" };
    const ctxCompanyB = { orgId: "org_beta", userId: "usr_same_id" };

    expect(tenantObjectName(ctxCompanyA)).toBe("org:org_alpha:user:usr_same_id");
    expect(tenantObjectName(ctxCompanyB)).toBe("org:org_beta:user:usr_same_id");

    const stubA = getUserStateStub(testEnv, ctxCompanyA);
    const stubB = getUserStateStub(testEnv, ctxCompanyB);

    await stubA.addToDraft({
      customerId: "CUST-ALPHA",
      items: [{ productId: "SKU-A1", quantity: 3 }],
    });

    const draftA = await stubA.getDraft();
    const draftB = await stubB.getDraft();

    expect(draftA?.customerId).toBe("CUST-ALPHA");
    expect(draftA?.items).toEqual([{ productId: "SKU-A1", quantity: 3 }]);
    expect(draftB).toBeNull();
  });

  it("clears stale drafts after 24 hours via Durable Object alarm and keeps fresh drafts", async () => {
    const stub = getUserStateStub(testEnv, {
      orgId: "org_alarm_test",
      userId: "usr_alarm_1",
    });

    const staleNow = Date.now() - DRAFT_TTL_MS - 60_000;
    await stub.addToDraft(
      {
        customerId: "CUST-STALE",
        items: [{ productId: "SKU-OLD", quantity: 2 }],
      },
      staleNow,
    );
    expect(await stub.getDraft()).not.toBeNull();

    const ranStale = await runDurableObjectAlarm(stub);
    expect(ranStale).toBe(true);
    expect(await stub.getDraft()).toBeNull();

    await stub.addToDraft({
      customerId: "CUST-FRESH",
      items: [{ productId: "SKU-NEW", quantity: 4 }],
    });
    const ranFresh = await runDurableObjectAlarm(stub);
    expect(ranFresh).toBe(true);
    expect((await stub.getDraft())?.customerId).toBe("CUST-FRESH");
  });

  it("enforces an exact 20/min per-user rate limit under truly simultaneous calls", async () => {
    const userSession = await authorizeUser({
      name: "Rate Limit User",
      email: `ratelimit-${crypto.randomUUID().slice(0, 8)}@stockroom.pk`,
      password: "Password12345!",
    });
    const otherUser = await authorizeUser({
      name: "Other User",
      email: `other-${crypto.randomUUID().slice(0, 8)}@stockroom.pk`,
      password: "Password12345!",
    });

    // Fire 25 truly simultaneous write tool calls for userSession.
    const results = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT_MAX + 5 }, (_, idx) =>
        callMcpTool(
          userSession.accessToken,
          "create_note",
          {
            account: `ACCT-${idx}`,
            title: `Note ${idx}`,
            body: `Simultaneous write test #${idx}`,
          },
          idx + 1,
        ),
      ),
    );

    const succeeded = results.filter((r) => !r.isError);
    const rejected = results.filter((r) => r.isError);

    expect(succeeded).toHaveLength(WRITE_RATE_LIMIT_MAX);
    expect(rejected).toHaveLength(5);
    expect(rejected[0]?.content[0]?.text).toMatch(/rate limit exceeded/i);
    expect(rejected[0]?.content[0]?.text).toMatch(/do not retry immediately/i);
    expect(rejected[0]?.content[0]?.text).toMatch(/try again after/i);

    // A different user must still have their full quota.
    const otherRes = await callMcpTool(
      otherUser.accessToken,
      "create_note",
      {
        account: "ACCT-OTHER",
        title: "Fresh Quota",
        body: "Should succeed immediately",
      },
      99,
    );
    expect(otherRes.isError).not.toBe(true);
  });

  it("builds a draft order over multiple tool calls, clears it, and submits idempotently to Neon", async () => {
    const session = await authorizeUser({
      name: "Draft Order Rep",
      email: `draft-${crypto.randomUUID().slice(0, 8)}@stockroom.pk`,
      password: "Password12345!",
    });

    // Step 1: start draft with customerId
    const step1 = await callMcpTool(session.accessToken, "add_to_draft", {
      customerId: "CUST-01",
    });
    expect(step1.isError).not.toBe(true);

    // Step 2: add first product
    const step2 = await callMcpTool(session.accessToken, "add_to_draft", {
      items: [{ productId: "SKU-RICE-25KG", quantity: 2 }],
    });
    expect(step2.isError).not.toBe(true);

    // Step 3: add more of same product + another product
    const step3 = await callMcpTool(session.accessToken, "add_to_draft", {
      items: [
        { productId: "SKU-RICE-25KG", quantity: 3 },
        { productId: "SKU-OIL-5L", quantity: 4 },
      ],
    });
    expect(step3.isError).not.toBe(true);

    const view1 = await callMcpTool(session.accessToken, "view_draft", {});
    expect(view1.structuredContent?.hasDraft).toBe(true);
    const draft1 = view1.structuredContent?.draft as {
      draftOrderId: string;
      customerId: string;
      items: Array<{ productId: string; quantity: number }>;
    };
    expect(draft1.customerId).toBe("CUST-01");
    expect(draft1.items).toEqual([
      { productId: "SKU-RICE-25KG", quantity: 5 },
      { productId: "SKU-OIL-5L", quantity: 4 },
    ]);

    // Clear draft
    const confirmation = await callMcpTool(session.accessToken, "clear_draft", {});
    expect(confirmation.isError).toBe(true);
    const confirmationText = String(confirmation.content?.[0]?.text ?? "");
    const confirmationToken = confirmationText.match(/confirmationToken=([^\s]+)/)?.[1];
    expect(confirmationToken).toBeTruthy();
    const cleared = await callMcpTool(session.accessToken, "clear_draft", {
      confirmationToken,
    });
    expect(cleared.structuredContent?.cleared).toBe(true);
    const viewAfterClear = await callMcpTool(
      session.accessToken,
      "view_draft",
      {},
    );
    expect(viewAfterClear.structuredContent?.hasDraft).toBe(false);

    if (!hasRealNeon) {
      return;
    }

    let seededCustomerId = "CUST-01";
    let seededProductId = "PROD-01";
    await withPgClient(testEnv.DATABASE_URL!, async (client) => {
      await seedCompanyFromDemo(client, session.orgId);
      const custRes = await client.query<{ customer_id: string }>(
        `SELECT customer_id FROM public.customers WHERE org_id = $1 ORDER BY customer_id ASC LIMIT 1`,
        [session.orgId],
      );
      const prodRes = await client.query<{ product_id: string }>(
        `SELECT product_id FROM public.products WHERE org_id = $1 AND active = true ORDER BY product_id ASC LIMIT 1`,
        [session.orgId],
      );
      seededCustomerId = custRes.rows[0]!.customer_id;
      seededProductId = prodRes.rows[0]!.product_id;
    });

    // Build a real draft using seeded customer + product IDs, then submit.
    await callMcpTool(session.accessToken, "add_to_draft", {
      customerId: seededCustomerId,
      items: [{ productId: seededProductId, quantity: 2 }],
      status: "pending",
    });

    const submitted = await callMcpTool(
      session.accessToken,
      "submit_draft",
      {},
    );
    expect(submitted.isError).not.toBe(true);
    expect(submitted.structuredContent?.idempotentReplay).toBe(false);
    expect(submitted.structuredContent?.customerId).toBe(seededCustomerId);

    // Draft is cleared after successful submit.
    const viewAfterSubmit = await callMcpTool(
      session.accessToken,
      "view_draft",
      {},
    );
    expect(viewAfterSubmit.structuredContent?.hasDraft).toBe(false);
  });
});
