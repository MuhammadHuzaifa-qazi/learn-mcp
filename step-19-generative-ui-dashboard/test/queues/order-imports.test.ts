import { applyD1Migrations, type D1Migration } from "cloudflare:test";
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
import {
  IMPORT_BATCH_SIZE,
  ImportValidationError,
  isTransientQueueError,
  MAX_IMPORT_CSV_BYTES,
  parseOrderImportCsv,
  processDeadLetterImportMessage,
  processOrderImportBatchMessage,
  splitIntoBatches,
  type OrderImportBatchMessage,
} from "../../src/order-imports";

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
        client_name: "Vitest Step 12 Queues Client",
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
  authorizeUrl.searchParams.set("state", "state_vitest_step12");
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

describe("Step 12 — CSV parsing, batching, and error classification (unit)", () => {
  it("parses valid CSV headers and rows with 1-based row numbers", () => {
    const csv = [
      "customer_id,product_id,quantity,order_date,status,unit_price",
      "CUST-01,SKU-RICE-25KG,10,2026-12-01,paid,4200",
      "CUST-02,SKU-OIL-5L,5,2026-12-02,pending,",
    ].join("\n");

    const parsed = parseOrderImportCsv(csv);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      rowNumber: 1,
      customerId: "CUST-01",
      productId: "SKU-RICE-25KG",
      quantity: "10",
      orderDate: "2026-12-01",
      status: "paid",
      unitPrice: "4200",
    });
    expect(parsed.rows[1]).toEqual({
      rowNumber: 2,
      customerId: "CUST-02",
      productId: "SKU-OIL-5L",
      quantity: "5",
      orderDate: "2026-12-02",
      status: "pending",
    });
  });

  it("rejects CSV missing required headers or exceeding the 256 KB size limit", () => {
    expect(() =>
      parseOrderImportCsv("customer_id,quantity\nCUST-01,5"),
    ).toThrow(ImportValidationError);

    const hugeRow = "CUST-01,SKU-RICE-25KG,1,2026-12-01,paid\n";
    const oversizedCsv =
      "customer_id,product_id,quantity,order_date,status\n" +
      hugeRow.repeat(Math.ceil(MAX_IMPORT_CSV_BYTES / hugeRow.length) + 10);
    expect(() => parseOrderImportCsv(oversizedCsv)).toThrow(
      /256,000-byte|File Uploads/,
    );
  });

  it("splits rows into batches of 50 and classifies transient vs permanent errors", () => {
    const items = Array.from({ length: 125 }, (_, i) => i + 1);
    const batches = splitIntoBatches(items, IMPORT_BATCH_SIZE);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(50);
    expect(batches[1]).toHaveLength(50);
    expect(batches[2]).toHaveLength(25);

    expect(isTransientQueueError(new Error("Hyperdrive connection timeout"))).toBe(
      true,
    );
    const pgDeadlock = Object.assign(new Error("deadlock detected"), {
      code: "40P01",
    });
    expect(isTransientQueueError(pgDeadlock)).toBe(true);

    const pgFkViolation = Object.assign(new Error("fk violation"), {
      code: "23503",
    });
    expect(isTransientQueueError(pgFkViolation)).toBe(false);
  });
});

const testEnv = env as unknown as TestEnv;
const hasRealNeon =
  Boolean(testEnv.DATABASE_URL) &&
  !isPlaceholderPostgresUrl(testEnv.DATABASE_URL);

describe.runIf(hasRealNeon)(
  "Step 12 — Background Bulk Order Imports with Cloudflare Queues (Neon + D1)",
  () => {
    let companyA: ConnectedSession;
    let companyB: ConnectedSession;

    beforeAll(async () => {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

      await ensureDatabaseExists(
        testEnv.DATABASE_URL!,
        DEDICATED_ENTERPRISE_DB_NAME,
      );
      await migrateAllTenantDatabases(
        [
          {
            label: "shared",
            binding: "HYPERDRIVE",
            ownerConnectionString: testEnv.DATABASE_URL!,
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

      const suffix = crypto.randomUUID().slice(0, 8);
      companyA = await authorizeUser({
        email: `queues-a-${suffix}@example.test`,
        password: "StrongPassword!123",
        name: "Queues Alpha Admin",
      });
      companyB = await authorizeUser({
        email: `queues-b-${suffix}@example.test`,
        password: "StrongPassword!123",
        name: "Queues Beta Admin",
      });

      await withPgClient(testEnv.DATABASE_URL!, async (client) => {
        await seedCompanyFromDemo(client, companyA.orgId);
        await seedCompanyFromDemo(client, companyB.orgId);
      });
    });

    it("processes valid + bad rows idempotently under duplicate delivery and isolates across tenants", async () => {
      const csv = [
        "customer_id,product_id,quantity,order_date,status",
        "CUST-01,SKU-RICE-25KG,4,2026-12-01,paid",
        "CUST-01,SKU-OIL-5L,2,2026-02-30,pending", // bad calendar date
        "CUST-999,SKU-RICE-25KG,3,2026-12-02,paid", // unknown customer
        "CUST-02,SKU-ATTA-10KG,6,2026-12-03,shipped",
      ].join("\n");

      const startRes = await callMcpTool(
        companyA.accessToken,
        "bulk_import_orders",
        { csv },
      );
      expect(startRes.isError).toBeFalsy();
      const importId = String(startRes.structuredContent!.importId);
      expect(importId).toMatch(/^IMP-\d{8}-[A-F0-9]{8}$/);
      expect(startRes.structuredContent!.totalRows).toBe(4);
      expect(startRes.structuredContent!.totalBatches).toBe(1);

      const batchMessage: OrderImportBatchMessage = {
        kind: "order-import-batch",
        version: 1,
        importId,
        batchIndex: 0,
        totalBatches: 1,
        envelope: {
          orgId: companyA.orgId,
          userId: companyA.userId,
          requestId: "req-step12-idem",
        },
        rows: parseOrderImportCsv(csv).rows,
      };

      // Deliver once
      const firstRun = await processOrderImportBatchMessage(
        testEnv,
        batchMessage,
      );
      expect(firstRun.outcome).toBe("processed");

      // Deliver the exact same batch a SECOND time (at-least-once delivery)
      const secondRun = await processOrderImportBatchMessage(
        testEnv,
        batchMessage,
      );
      expect(secondRun.outcome).toBe("processed");

      // Verify exact idempotent counts via get_import_status
      const statusRes = await callMcpTool(
        companyA.accessToken,
        "get_import_status",
        { importId },
      );
      expect(statusRes.isError).toBeFalsy();
      expect(statusRes.structuredContent!.status).toBe("completed_with_errors");
      expect(statusRes.structuredContent!.finished).toBe(true);
      expect(statusRes.structuredContent!.rowsSucceeded).toBe(2);
      expect(statusRes.structuredContent!.rowsFailed).toBe(2);
      expect(statusRes.structuredContent!.rowsDone).toBe(4);

      // Verify DB has exactly 2 imported orders for this importId (no duplicates)
      const orderCount = await withPgClient(
        testEnv.DATABASE_URL!,
        async (client) => {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            companyA.orgId,
          ]);
          const res = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE org_id = $1 AND import_id = $2`,
            [companyA.orgId, importId],
          );
          await client.query("COMMIT");
          return Number(res.rows[0]!.cnt);
        },
      );
      expect(orderCount).toBe(2);

      // Cross-tenant isolation: Company B cannot read Company A's import
      const crossRead = await callMcpTool(
        companyB.accessToken,
        "get_import_status",
        { importId },
      );
      expect(crossRead.isError).toBe(true);

      // Cross-tenant queue message forgery: Company B envelope targeting Company A's importId
      const forged = await processOrderImportBatchMessage(testEnv, {
        ...batchMessage,
        envelope: {
          orgId: companyB.orgId,
          userId: companyB.userId,
          requestId: "req-forged",
        },
      });
      expect(forged.outcome).toBe("ignored");
    });

    it("refuses remaining batches when the user is removed mid-import (authority at run time)", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const removableUser = await authorizeUser({
        email: `queues-remove-${suffix}@example.test`,
        password: "StrongPassword!123",
        name: "Removable Admin",
      });
      await withPgClient(testEnv.DATABASE_URL!, async (client) => {
        await seedCompanyFromDemo(client, removableUser.orgId);
      });

      const csv = [
        "customer_id,product_id,quantity,order_date,status",
        "CUST-01,SKU-RICE-25KG,1,2026-12-01,paid",
        "CUST-01,SKU-OIL-5L,2,2026-12-02,paid",
      ].join("\n");
      const parsed = parseOrderImportCsv(csv);

      const startRes = await callMcpTool(
        removableUser.accessToken,
        "bulk_import_orders",
        { csv },
      );
      expect(startRes.isError).toBeFalsy();
      const importId = String(startRes.structuredContent!.importId);

      // Process batch 1 (row 1) while user is still an active admin
      const batch1: OrderImportBatchMessage = {
        kind: "order-import-batch",
        version: 1,
        importId,
        batchIndex: 0,
        totalBatches: 2,
        envelope: {
          orgId: removableUser.orgId,
          userId: removableUser.userId,
          requestId: "req-remove-1",
        },
        rows: [parsed.rows[0]!],
      };
      const res1 = await processOrderImportBatchMessage(testEnv, batch1);
      expect(res1.outcome).toBe("processed");

      // Remove user from the company in D1 mid-import
      await testEnv.DB.prepare(
        `DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`,
      )
        .bind(removableUser.userId, removableUser.orgId)
        .run();

      // Batch 2 (row 2) must be REFUSED and never written to public.orders
      const batch2: OrderImportBatchMessage = {
        ...batch1,
        batchIndex: 1,
        rows: [parsed.rows[1]!],
      };
      const res2 = await processOrderImportBatchMessage(testEnv, batch2);
      expect(res2.outcome).toBe("refused");

      // Verify import is marked refused and only row 1 exists in public.orders
      const dbCheck = await withPgClient(
        testEnv.DATABASE_URL!,
        async (client) => {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            removableUser.orgId,
          ]);
          const imp = await client.query<{
            status: string;
            refusal_reason: string | null;
          }>(
            `SELECT status, refusal_reason FROM public.imports WHERE org_id = $1 AND import_id = $2`,
            [removableUser.orgId, importId],
          );
          const ord = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE org_id = $1 AND import_id = $2`,
            [removableUser.orgId, importId],
          );
          await client.query("COMMIT");
          return {
            status: imp.rows[0]!.status,
            refusalReason: imp.rows[0]!.refusal_reason,
            orderCount: Number(ord.rows[0]!.cnt),
          };
        },
      );
      expect(dbCheck.status).toBe("refused");
      expect(dbCheck.refusalReason).toMatch(/no longer an active member/i);
      expect(dbCheck.orderCount).toBe(1);
    });

    it("refuses remaining batches when the user is demoted from admin to member mid-import", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const demotedUser = await authorizeUser({
        email: `queues-demote-${suffix}@example.test`,
        password: "StrongPassword!123",
        name: "Demoted Admin",
      });
      await withPgClient(testEnv.DATABASE_URL!, async (client) => {
        await seedCompanyFromDemo(client, demotedUser.orgId);
      });

      const csv = [
        "customer_id,product_id,quantity,order_date,status",
        "CUST-01,SKU-RICE-25KG,1,2026-12-01,paid",
        "CUST-01,SKU-OIL-5L,2,2026-12-02,paid",
      ].join("\n");
      const parsed = parseOrderImportCsv(csv);

      const startRes = await callMcpTool(
        demotedUser.accessToken,
        "bulk_import_orders",
        { csv },
      );
      const importId = String(startRes.structuredContent!.importId);

      // Process row 1 as admin
      const batch1: OrderImportBatchMessage = {
        kind: "order-import-batch",
        version: 1,
        importId,
        batchIndex: 0,
        totalBatches: 2,
        envelope: {
          orgId: demotedUser.orgId,
          userId: demotedUser.userId,
          requestId: "req-demote-1",
        },
        rows: [parsed.rows[0]!],
      };
      expect(
        (await processOrderImportBatchMessage(testEnv, batch1)).outcome,
      ).toBe("processed");

      // Demote user to 'member' in D1 mid-import
      await testEnv.DB.prepare(
        `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`,
      )
        .bind(demotedUser.userId, demotedUser.orgId)
        .run();

      // Batch 2 must be refused
      const batch2: OrderImportBatchMessage = {
        ...batch1,
        batchIndex: 1,
        rows: [parsed.rows[1]!],
      };
      const res2 = await processOrderImportBatchMessage(testEnv, batch2);
      expect(res2.outcome).toBe("refused");

      const statusRes = await callMcpTool(
        demotedUser.accessToken,
        "get_import_status",
        { importId },
      );
      expect(statusRes.isError).toBeFalsy();
      expect(statusRes.structuredContent!.status).toBe("refused");
      expect(statusRes.structuredContent!.finished).toBe(true);
      expect(String(statusRes.structuredContent!.refusalReason)).toMatch(
        /require the 'admin' role/i,
      );
    });

    it("finalizes dead-lettered batches so an import never waits forever", async () => {
      const csv = [
        "customer_id,product_id,quantity,order_date,status",
        "CUST-01,SKU-RICE-25KG,5,2026-12-01,paid",
      ].join("\n");

      const startRes = await callMcpTool(
        companyA.accessToken,
        "bulk_import_orders",
        { csv },
      );
      const importId = String(startRes.structuredContent!.importId);

      const dlqResult = await processDeadLetterImportMessage(testEnv, {
        kind: "order-import-batch",
        version: 1,
        importId,
        batchIndex: 0,
        totalBatches: 1,
        envelope: {
          orgId: companyA.orgId,
          userId: companyA.userId,
          requestId: "req-dlq-1",
        },
        rows: parseOrderImportCsv(csv).rows,
      });
      expect(dlqResult.outcome).toBe("marked_failed");

      const statusRes = await callMcpTool(
        companyA.accessToken,
        "get_import_status",
        { importId },
      );
      expect(statusRes.isError).toBeFalsy();
      expect(statusRes.structuredContent!.status).toBe("failed");
      expect(statusRes.structuredContent!.finished).toBe(true);
      expect(statusRes.structuredContent!.rowsFailed).toBe(1);
    });
  },
);
