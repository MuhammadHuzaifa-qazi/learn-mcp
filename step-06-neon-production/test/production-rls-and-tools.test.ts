import { validateCimdMetadata, validateClientIdUrl } from "@better-auth/cimd";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSafeCimdFetch } from "../src/cimd-fetch";
import {
  buildConnectorConnectionString,
  buildPgClientConfig,
  CONNECTOR_ROLE_NAME,
  forTenant,
  withPgClient,
} from "../src/db/client";
import {
  applySqlMigrations,
  configureConnectorRolePassword,
  seedCompanyFromDemo,
  type SqlMigrationInput,
} from "../src/db/migrate";
import { createOrder, listOrders } from "../src/production-tools";
import {
  assertSqlScopesTenantTables,
  withOrgIdQueryAudit,
} from "../src/query-guard";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareDatabaseDesigns,
  describeSalesSchema,
  DESIGN_COMPARISONS,
  getSalesSummary,
} from "../src/sales-queries";

interface TestEnv extends Env {
  TEST_CONNECTOR_PASSWORD: string;
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
}

interface AuthTestTenant {
  accessToken: string;
  userId: string;
  orgId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let idx = 0; idx < bytes.length; idx += 1) {
    binary += String.fromCharCode(bytes[idx]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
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
    .map((cookie) => cookie.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function signUpAndAuthorizeMcpClient(options: {
  name: string;
  email: string;
  password: string;
  existingAccount?: boolean;
  selectOrgId?: string;
  targetResource?: string;
}): Promise<AuthTestTenant> {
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
        client_name: "Vitest Step 06 MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(registerRes.status, await registerRes.clone().text()).toBe(201);
  const clientData = (await registerRes.json()) as { client_id: string };

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientData.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:access");
  authorizeUrl.searchParams.set("state", "state_vitest_step06");
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (options.targetResource !== "") {
    authorizeUrl.searchParams.set(
      "resource",
      options.targetResource ?? "http://localhost/mcp",
    );
  }

  const authorizeRes = await exports.default.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: { host: "localhost" },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  const loginLocation = new URL(
    authorizeRes.headers.get("location")!,
    "http://localhost",
  );
  expect(loginLocation.pathname).toBe("/login");
  const signedLoginQuery = loginLocation.search.slice(1);

  const authEndpoint = options.existingAccount
    ? "http://localhost/api/auth/sign-in/email"
    : "http://localhost/api/auth/sign-up/email";
  const authBody = options.existingAccount
    ? {
        email: options.email,
        password: options.password,
        oauth_query: signedLoginQuery,
      }
    : {
        name: options.name,
        email: options.email,
        password: options.password,
        oauth_query: signedLoginQuery,
      };

  const signRes = await exports.default.fetch(
    new Request(authEndpoint, {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(authBody),
    }),
  );
  expect(signRes.status, await signRes.clone().text()).toBe(200);
  const cookieHeader = extractCookieHeader(signRes);
  const signJson = (await signRes.json()) as { url?: string };
  const consentLocation = new URL(signJson.url!, "http://localhost");
  const signedConsentQuery = consentLocation.search.slice(1);

  if (options.selectOrgId) {
    const setActiveRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/organization/set-active", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: cookieHeader,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ organizationId: options.selectOrgId }),
      }),
    );
    expect(setActiveRes.status, await setActiveRes.clone().text()).toBe(200);
  }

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
        oauth_query: signedConsentQuery,
      }),
    }),
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentJson = (await consentRes.json()) as { url: string };
  const callbackUrl = new URL(consentJson.url);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientData.client_id,
    code: code!,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  if (options.targetResource !== "") {
    tokenForm.set("resource", options.targetResource ?? "http://localhost/mcp");
  }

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
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };

  const userRow = await env.DB.prepare(
    `SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1`,
  )
    .bind(options.email)
    .first<{ id: string }>();

  const memberRow = options.selectOrgId
    ? { organizationId: options.selectOrgId }
    : await env.DB.prepare(
        `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
      )
        .bind(userRow!.id)
        .first<{ organizationId: string }>();

  return {
    accessToken: tokenJson.access_token,
    userId: userRow!.id,
    orgId: memberRow!.organizationId,
  };
}

/** Sends one authenticated JSON-RPC message to `/mcp`. */
async function mcp(accessToken: string, body: unknown): Promise<any> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);

  const text = await response.text();
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("")
    : text;
  // any: each test asserts the exact response shape.
  return JSON.parse(json);
}

function callTool(
  accessToken: string,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
) {
  return mcp(accessToken, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

interface DataMatrixTableProbe {
  table: string;
  crossTenantInsertSql: string;
  crossTenantInsertParams: (otherOrgId: string) => unknown[];
  crossTenantUpdateSql: string;
}

const BUSINESS_MATRIX_PROBES: DataMatrixTableProbe[] = [
  {
    table: "public.categories",
    crossTenantInsertSql:
      "INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct) VALUES ($1, 'CAT-MATRIX-PROBE', 'Matrix Probe Category', 5.00)",
    crossTenantInsertParams: (otherOrgId) => [otherOrgId],
    crossTenantUpdateSql:
      "UPDATE public.categories SET tax_rate_pct = 99.00 WHERE org_id = $1",
  },
  {
    table: "public.customers",
    crossTenantInsertSql:
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CUST-MATRIX-PROBE', 'Matrix Probe', 'probe@matrix.example', 'Multan')",
    crossTenantInsertParams: (otherOrgId) => [otherOrgId],
    crossTenantUpdateSql:
      "UPDATE public.customers SET city = 'Hijacked' WHERE org_id = $1",
  },
  {
    table: "public.products",
    crossTenantInsertSql:
      "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active) VALUES ($1, 'SKU-MATRIX-PROBE', 'SKU-MATRIX-PROBE', 'Matrix Probe SKU', 'CAT-STAPLES', 100.00, true)",
    crossTenantInsertParams: (otherOrgId) => [otherOrgId],
    crossTenantUpdateSql:
      "UPDATE public.products SET catalog_price = 1.00 WHERE org_id = $1",
  },
  {
    table: "public.orders",
    crossTenantInsertSql:
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-MATRIX-PROBE', 'CUST-01', '2026-12-05', 'pending')",
    crossTenantInsertParams: (otherOrgId) => [otherOrgId],
    crossTenantUpdateSql:
      "UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1",
  },
  {
    table: "public.order_items",
    crossTenantInsertSql:
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'ORD-2026-001', 'SKU-SAFFRON-50G', 1, 4500.00)",
    crossTenantInsertParams: (otherOrgId) => [otherOrgId],
    crossTenantUpdateSql:
      "UPDATE public.order_items SET quantity = 999 WHERE org_id = $1",
  },
];

/**
 * Lesson 19.12 Data Matrix check across all 10 business + staging tables as
 * `stockroom_app` inside an active `forTenant` transaction for `callerOrgId`.
 */
async function assertTableDataMatrix(
  client: Client,
  callerOrgId: string,
  otherOrgId: string,
): Promise<void> {
  // 1. Batched unfiltered SELECT across every business and staging table (no WHERE clause!)
  const selectRes = await client.query<{ tbl: string; org_id: string }>(`
    SELECT 'public.categories'::text AS tbl, org_id FROM public.categories
    UNION ALL SELECT 'public.customers', org_id FROM public.customers
    UNION ALL SELECT 'public.products', org_id FROM public.products
    UNION ALL SELECT 'public.orders', org_id FROM public.orders
    UNION ALL SELECT 'public.order_items', org_id FROM public.order_items
    UNION ALL SELECT 'staging.flat_sales', org_id FROM staging.flat_sales
    UNION ALL SELECT 'staging.sales_1nf', org_id FROM staging.sales_1nf
    UNION ALL SELECT 'staging.orders_2nf', org_id FROM staging.orders_2nf
    UNION ALL SELECT 'staging.products_2nf', org_id FROM staging.products_2nf
    UNION ALL SELECT 'staging.order_items_2nf', org_id FROM staging.order_items_2nf
  `);

  for (const row of selectRes.rows) {
    if (row.org_id !== callerOrgId) {
      throw new Error(
        `Data Matrix leak on SELECT ${row.tbl}: caller "${callerOrgId}" saw row from "${row.org_id}"`,
      );
    }
  }

  // 2. Cross-tenant UPDATE and DELETE across all 5 business tables (must affect 0 rows)
  await client.query("SAVEPOINT matrix_write_sp");
  try {
    // Delete children before parents in case a broken policy ever permitted deletes
    for (const probe of [...BUSINESS_MATRIX_PROBES].reverse()) {
      const updateRes = await client.query(probe.crossTenantUpdateSql, [
        otherOrgId,
      ]);
      if ((updateRes.rowCount ?? 0) > 0) {
        throw new Error(
          `Data Matrix leak on UPDATE ${probe.table}: caller "${callerOrgId}" modified ${updateRes.rowCount} row(s) of "${otherOrgId}"`,
        );
      }

      const deleteRes = await client.query(
        `DELETE FROM ${probe.table} WHERE org_id = $1`,
        [otherOrgId],
      );
      if ((deleteRes.rowCount ?? 0) > 0) {
        throw new Error(
          `Data Matrix leak on DELETE ${probe.table}: caller "${callerOrgId}" deleted ${deleteRes.rowCount} row(s) of "${otherOrgId}"`,
        );
      }
    }
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT matrix_write_sp");
    await client.query("RELEASE SAVEPOINT matrix_write_sp");
  }

  // 3. Cross-tenant INSERT claiming `otherOrgId` must be rejected by RLS `WITH CHECK`
  for (const probe of BUSINESS_MATRIX_PROBES) {
    await client.query("SAVEPOINT matrix_insert_sp");
    let insertSucceeded = false;
    try {
      await client.query(
        probe.crossTenantInsertSql,
        probe.crossTenantInsertParams(otherOrgId),
      );
      insertSucceeded = true;
    } catch {
      insertSucceeded = false;
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT matrix_insert_sp");
      await client.query("RELEASE SAVEPOINT matrix_insert_sp");
    }

    if (insertSucceeded) {
      throw new Error(
        `Data Matrix leak on INSERT ${probe.table}: caller "${callerOrgId}" was allowed to insert a row for "${otherOrgId}" (missing or permissive WITH CHECK)!`,
      );
    }
  }
}

/**
 * Verifies that running queries outside `forTenant` (no `app.tenant_id` set)
 * fails closed: sees 0 rows across every business table.
 */
async function assertFailsClosedOutsideForTenant(client: Client): Promise<void> {
  const res = await client.query<{ tbl: string; cnt: number }>(`
    SELECT 'public.categories'::text AS tbl, count(*)::int AS cnt FROM public.categories
    UNION ALL SELECT 'public.customers', count(*)::int FROM public.customers
    UNION ALL SELECT 'public.products', count(*)::int FROM public.products
    UNION ALL SELECT 'public.orders', count(*)::int FROM public.orders
    UNION ALL SELECT 'public.order_items', count(*)::int FROM public.order_items
  `);
  for (const row of res.rows) {
    if (row.cnt > 0) {
      throw new Error(
        `Fail-closed check failed on ${row.tbl}: query outside forTenant saw ${row.cnt} row(s) with no tenant set!`,
      );
    }
  }
}

describe("learn-mcp-step-06 (Hyperdrive, paginated & transactional tools, least-privilege role, and forced RLS)", () => {
  const createdTestOrgIds: string[] = [];
  const runSuffix = crypto.randomUUID().slice(0, 8);
  let alice!: AuthTestTenant;
  let bilal!: AuthTestTenant;
  let connectorUrl = "";

  beforeAll(async () => {
    const testEnv = env as TestEnv;
    await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);

    if (!testEnv.DATABASE_URL?.trim()) {
      return;
    }

    connectorUrl = buildConnectorConnectionString(
      testEnv.DATABASE_URL,
      testEnv.TEST_CONNECTOR_PASSWORD,
    );

    alice = await signUpAndAuthorizeMcpClient({
      name: "Alice Raza",
      email: `alice-${runSuffix}@karachidist.example`,
      password: "Password123!",
    });
    bilal = await signUpAndAuthorizeMcpClient({
      name: "Bilal Khan",
      email: `bilal-${runSuffix}@lahoreretail.example`,
      password: "Password123!",
    });
    createdTestOrgIds.push(alice.orgId, bilal.orgId);

    await withPgClient(testEnv.DATABASE_URL, async (ownerClient) => {
      await applySqlMigrations(ownerClient, testEnv.TEST_NEON_MIGRATIONS);
      await configureConnectorRolePassword(
        ownerClient,
        testEnv.TEST_CONNECTOR_PASSWORD,
      );

      const aliceSeed = await seedCompanyFromDemo(ownerClient, alice.orgId);
      const bilalSeed = await seedCompanyFromDemo(ownerClient, bilal.orgId);
      expect(aliceSeed.orders).toBe(16);
      expect(bilalSeed.orders).toBe(16);

      // Seed a Bilal-exclusive customer & product (to verify Lesson 19.10 identical
      // "not found" errors) plus an inactive product in Alice's company.
      await ownerClient.query("BEGIN");
      await ownerClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        bilal.orgId,
      ]);
      await ownerClient.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'CUST-BILAL-ONLY', 'Bilal Exclusive Mart', 'vip@bilal.example', 'Faisalabad')`,
        [bilal.orgId],
      );
      await ownerClient.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active)
         VALUES ($1, 'SKU-BILAL-SECRET', 'SKU-BILAL-SECRET', 'Bilal Private Reserve Tea', 'CAT-BEV', 3200.00, true)`,
        [bilal.orgId],
      );
      await ownerClient.query("COMMIT");

      await ownerClient.query("BEGIN");
      await ownerClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        alice.orgId,
      ]);
      await ownerClient.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active)
         VALUES ($1, 'SKU-DISCONTINUED', 'SKU-DISCONTINUED', 'Retired Tin 1kg', 'CAT-SPICES', 990.00, false)`,
        [alice.orgId],
      );
      await ownerClient.query("COMMIT");
    });
  }, 90_000);

  afterAll(async () => {
    if (createdTestOrgIds.length === 0 || !env.DATABASE_URL?.trim()) {
      return;
    }
    await withPgClient(env.DATABASE_URL, async (client) => {
      for (const orgId of createdTestOrgIds) {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);
          await client.query(
            `DELETE FROM public.order_items WHERE org_id = $1`,
            [orgId],
          );
          await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [
            orgId,
          ]);
          await client.query(`DELETE FROM public.products WHERE org_id = $1`, [
            orgId,
          ]);
          await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [
            orgId,
          ]);
          await client.query(
            `DELETE FROM public.categories WHERE org_id = $1`,
            [orgId],
          );
          await client.query(
            `DELETE FROM staging.flat_sales WHERE org_id = $1`,
            [orgId],
          );
          await client.query("COMMIT");
        } catch {
          await client.query("ROLLBACK").catch(() => {});
        }
      }
    }).catch(() => {});
  }, 60_000);

  it("enforces OAuth 2.1 + CIMD, Hyperdrive socket vs direct TLS pg config, tool annotations, and SQL org_id guard", async () => {
    const unauthRes = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
    );

    const asRes = await exports.default.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server", {
        headers: { host: "localhost" },
      }),
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      code_challenge_methods_supported?: string[];
    };
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    const redirectFetcher = createSafeCimdFetch(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://internal.example/meta.json" },
        }),
    );
    await expect(
      redirectFetcher("https://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("refuses HTTP redirect status 302");

    expect(validateClientIdUrl("https://chatgpt.com/oauth/client.json")).toBeNull();
    expect(
      validateCimdMetadata(
        "https://chatgpt.com/oauth/client.json",
        {
          client_id: "https://chatgpt.com/oauth/client.json",
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        { metadataProfile: "mcp-2026-07-28" },
      ).valid,
    ).toBe(true);

    expect(() => buildPgClientConfig("")).toThrow("not configured");
    expect(() =>
      buildPgClientConfig(
        "postgresql://neondb_owner:replace-with-password@ep-example-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
      ),
    ).toThrow("placeholder");

    const hyperdriveConfig = buildPgClientConfig(
      "postgresql://stockroom_app:s3cr3t@abc123.hyperdrive.local:5432/neondb",
    );
    expect(hyperdriveConfig.ssl).toBeUndefined();
    expect(hyperdriveConfig.application_name).toBe("learn-mcp-step-06");

    const directNeonConfig = buildPgClientConfig(
      "postgresql://stockroom_app:s3cr3t@ep-real-987654.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
    );
    expect(directNeonConfig.connectionString).not.toContain("channel_binding");
    expect(directNeonConfig.ssl).toEqual({ rejectUnauthorized: true });

    expect(() =>
      assertSqlScopesTenantTables("SELECT order_id FROM public.orders ORDER BY order_id"),
    ).toThrow("missing WHERE org_id filter");
    expect(() =>
      assertSqlScopesTenantTables(
        "SELECT o.order_id FROM public.orders o WHERE o.org_id = $1 ORDER BY o.order_id",
      ),
    ).not.toThrow();

    const adminUser = await signUpAndAuthorizeMcpClient({
      name: "Admin User",
      email: "admin-step06@stockroom.example",
      password: "Password123!",
    });

    const toolsList = await mcp(adminUser.accessToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const tools = toolsList.result.tools as Array<{
      name: string;
      annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }>;

    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.title?.length).toBeGreaterThan(3);
      if (tool.name === "create_order") {
        expect(tool.annotations?.readOnlyHint).toBe(false);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(false);
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(true);
      }
    }
  });

  it("enforces NOBYPASSRLS on stockroom_app, forces RLS on all tables, and closes Lesson 19.10 privilege gaps", async () => {
    const testEnv = env as TestEnv;
    expect(testEnv.DATABASE_URL?.trim()).toBeTruthy();

    await withPgClient(testEnv.DATABASE_URL, async (ownerClient) => {
      // Prompt 3 mandatory check: read `rolbypassrls` for `stockroom_app` and fail if true.
      const roleRes = await ownerClient.query<{
        rolname: string;
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
      }>(
        `SELECT rolname, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolinherit
         FROM pg_catalog.pg_roles
         WHERE rolname = $1`,
        [CONNECTOR_ROLE_NAME],
      );
      expect(roleRes.rows).toEqual([
        {
          rolname: CONNECTOR_ROLE_NAME,
          rolbypassrls: false,
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolinherit: false,
        },
      ]);

      const bypassMembershipRes = await ownerClient.query<{ parent_role: string }>(
        `SELECT r.rolname AS parent_role
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
         JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
         WHERE member_role.rolname = $1
           AND (r.rolbypassrls = true OR r.rolsuper = true OR r.rolname = 'neon_superuser')`,
        [CONNECTOR_ROLE_NAME],
      );
      expect(bypassMembershipRes.rows).toEqual([]);

      const rlsTablesRes = await ownerClient.query<{
        full_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT
           (ns.nspname || '.' || cls.relname)::text AS full_name,
           cls.relrowsecurity,
           cls.relforcerowsecurity
         FROM pg_catalog.pg_class cls
         JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname IN ('public', 'staging')
           AND cls.relkind = 'r'
           AND cls.relname <> 'schema_migrations'
         ORDER BY 1`,
      );
      expect(rlsTablesRes.rows).toHaveLength(10);
      for (const tbl of rlsTablesRes.rows) {
        expect(tbl.relrowsecurity, `${tbl.full_name} ENABLE RLS`).toBe(true);
        expect(tbl.relforcerowsecurity, `${tbl.full_name} FORCE RLS`).toBe(true);
      }

      const policiesRes = await ownerClient.query<{
        roles: string[];
        qual: string;
        with_check: string;
      }>(
        `SELECT roles::text[], qual::text, with_check::text
         FROM pg_catalog.pg_policies
         WHERE schemaname IN ('public', 'staging')`,
      );
      expect(policiesRes.rows).toHaveLength(10);
      for (const pol of policiesRes.rows) {
        expect(pol.roles).toContain("public");
        expect(pol.qual).toContain("current_setting('app.tenant_id'");
        expect(pol.with_check).toContain("current_setting('app.tenant_id'");
      }

      const truncatePrivRes = await ownerClient.query<{
        full_name: string;
        connector_can_truncate: boolean;
        owner_can_truncate: boolean;
      }>(
        `SELECT
           (table_schema || '.' || table_name)::text AS full_name,
           has_table_privilege($1, quote_ident(table_schema) || '.' || quote_ident(table_name), 'TRUNCATE') AS connector_can_truncate,
           has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'TRUNCATE') AS owner_can_truncate
         FROM information_schema.tables
         WHERE table_schema IN ('public', 'staging')
           AND table_type = 'BASE TABLE'
           AND table_name <> 'schema_migrations'`,
        [CONNECTOR_ROLE_NAME],
      );
      for (const row of truncatePrivRes.rows) {
        expect(row.connector_can_truncate, `${row.full_name} connector TRUNCATE`).toBe(
          false,
        );
        expect(row.owner_can_truncate, `${row.full_name} owner TRUNCATE`).toBe(
          false,
        );
      }

      const unsafeObjectsRes = await ownerClient.query<{ name: string }>(
        `SELECT p.proname::text AS name
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace
         WHERE ns.nspname IN ('public', 'staging')
           AND p.prosecdef = true
           AND has_function_privilege($1, p.oid, 'EXECUTE')
         UNION ALL
         SELECT cls.relname::text AS name
         FROM pg_catalog.pg_class cls
         JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname IN ('public', 'staging')
           AND cls.relkind IN ('v', 'm')
           AND has_table_privilege($1, cls.oid, 'SELECT')
           AND (
             cls.relkind = 'm'
             OR NOT COALESCE('security_invoker=true' = ANY(cls.reloptions), false)
           )`,
        [CONNECTOR_ROLE_NAME],
      );
      expect(unsafeObjectsRes.rows).toEqual([]);
    });

    await withPgClient(connectorUrl, async (appClient) => {
      await expect(
        appClient.query("CREATE TABLE public.hacker_probe (id int)"),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        appClient.query("TRUNCATE TABLE public.orders"),
      ).rejects.toThrow(/permission denied/i);
    });
  });

  it("runs list_orders pagination/filters, get_sales_summary, and transactional create_order through Hyperdrive with identical not-found errors", async () => {
    // 1. Page through all 16 seeded orders (`limit: 6` -> 6 + 6 + 4)
    const seenOrderIds: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      const pageRes = await callTool(alice.accessToken, 100 + pageCount, "list_orders", {
        limit: 6,
        ...(cursor ? { cursor } : {}),
      });
      expect(pageRes.result.isError).toBeFalsy();
      const structured = pageRes.result.structuredContent as {
        organizationId: string;
        nextCursor: string | null;
        orders: Array<{ orderId: string; customerId: string }>;
      };
      expect(structured.organizationId).toBe(alice.orgId);
      for (const o of structured.orders) {
        expect(o.customerId).not.toBe("CUST-BILAL-ONLY");
        expect(seenOrderIds).not.toContain(o.orderId);
        seenOrderIds.push(o.orderId);
      }
      cursor = structured.nextCursor ?? undefined;
      pageCount += 1;
    } while (cursor && pageCount < 10);

    expect(pageCount).toBe(3);
    expect(seenOrderIds).toHaveLength(16);

    // 2. Filters & recoverable validation errors on `list_orders`
    const filteredOrdersRes = await callTool(alice.accessToken, 120, "list_orders", {
      customer: "Tariq",
      product: "SKU-OIL-5L",
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      limit: 10,
    });
    expect(filteredOrdersRes.result.isError).toBeFalsy();
    expect(
      filteredOrdersRes.result.structuredContent.orders.length,
    ).toBeGreaterThan(0);

    const [badRangeRes, badCursorRes] = await Promise.all([
      callTool(alice.accessToken, 121, "list_orders", {
        dateFrom: "2026-10-01",
        dateTo: "2026-05-01",
      }),
      callTool(alice.accessToken, 122, "list_orders", {
        cursor: "not-a-valid-cursor",
      }),
    ]);
    expect(badRangeRes.result.isError).toBe(true);
    expect(badRangeRes.result.content[0].text).toContain("cannot be after dateTo");
    expect(badCursorRes.result.isError).toBe(true);
    expect(badCursorRes.result.content[0].text).toContain("Invalid pagination cursor");

    // 3. `get_sales_summary` across `month`, `customer`, and `product`
    const [monthlySummary, customerSummary, productSummary] = await Promise.all([
      callTool(alice.accessToken, 130, "get_sales_summary", {
        groupBy: "month",
        year: 2026,
        limit: 12,
      }),
      callTool(alice.accessToken, 131, "get_sales_summary", {
        groupBy: "customer",
        year: 2026,
        limit: 5,
      }),
      callTool(alice.accessToken, 132, "get_sales_summary", {
        groupBy: "product",
        dateFrom: "2026-07-01",
        dateTo: "2026-12-31",
        limit: 5,
      }),
    ]);
    expect(monthlySummary.result.structuredContent.totals.totalRevenue).toBe(
      1039960,
    );
    expect(monthlySummary.result.structuredContent.rowCount).toBe(11);
    expect(customerSummary.result.structuredContent.rows[0]).toMatchObject({
      customerId: "CUST-01",
      customerName: "Tariq Traders",
      city: "Lahore",
      totalSpend: 469390,
    });
    expect(productSummary.result.structuredContent.rowCount).toBeGreaterThan(0);

    // 4. Lesson 19.10 identical "not found" errors + transactional rollback + order creation
    const [
      missingCustomerErr,
      otherTenantCustomerErr,
      missingProductErr,
      otherTenantProductErr,
      inactiveLineErr,
    ] = await Promise.all([
      callTool(alice.accessToken, 140, "create_order", {
        customerId: "CUST-NONEXISTENT",
        items: [{ productId: "SKU-SAFFRON-50G", quantity: 1 }],
      }),
      callTool(alice.accessToken, 141, "create_order", {
        customerId: "CUST-BILAL-ONLY",
        items: [{ productId: "SKU-SAFFRON-50G", quantity: 1 }],
      }),
      callTool(alice.accessToken, 142, "create_order", {
        customerId: "CUST-07",
        items: [{ productId: "SKU-NONEXISTENT", quantity: 1 }],
      }),
      callTool(alice.accessToken, 143, "create_order", {
        customerId: "CUST-07",
        items: [{ productId: "SKU-BILAL-SECRET", quantity: 1 }],
      }),
      callTool(alice.accessToken, 144, "create_order", {
        orderId: `ORD-ROLLBACK-${runSuffix.toUpperCase()}`,
        customerId: "CUST-07",
        items: [
          { productId: "SKU-SAFFRON-50G", quantity: 2 },
          { productId: "SKU-DISCONTINUED", quantity: 1 },
        ],
      }),
    ]);

    expect(
      otherTenantCustomerErr.result.content[0].text.replace(
        "CUST-BILAL-ONLY",
        "<ID>",
      ),
    ).toBe(
      missingCustomerErr.result.content[0].text.replace(
        "CUST-NONEXISTENT",
        "<ID>",
      ),
    );
    expect(
      otherTenantProductErr.result.content[0].text.replace(
        "SKU-BILAL-SECRET",
        "<SKU>",
      ),
    ).toBe(
      missingProductErr.result.content[0].text.replace(
        "SKU-NONEXISTENT",
        "<SKU>",
      ),
    );
    expect(inactiveLineErr.result.isError).toBe(true);

    // Mid-transaction failure AFTER inserting `orders` header rolls back cleanly with zero orphans
    const customFailedOrderId = `ORD-ROLLBACK-${runSuffix.toUpperCase()}`;
    await expect(
      forTenant(
        { connectionString: connectorUrl, orgId: alice.orgId },
        async (client) => {
          await client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, $2, 'CUST-07', '2026-12-05', 'pending')`,
            [alice.orgId, customFailedOrderId],
          );
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, $2, 'SKU-SAFFRON-50G', 0, 4500.00)`,
            [alice.orgId, customFailedOrderId],
          );
        },
      ),
    ).rejects.toThrow();

    const orphanCheck = await forTenant(
      { connectionString: connectorUrl, orgId: alice.orgId },
      (client) =>
        client.query(
          `SELECT order_id FROM public.orders WHERE org_id = $1 AND order_id = $2`,
          [alice.orgId, customFailedOrderId],
        ),
    );
    expect(orphanCheck.rows).toEqual([]);

    // Valid multi-line `create_order` copies `catalog_price` into `unit_price`
    const newOrderId = `ORD-NEW-${runSuffix.toUpperCase()}`;
    const createRes = await callTool(alice.accessToken, 145, "create_order", {
      orderId: newOrderId,
      customerId: "CUST-07",
      orderDate: "2026-12-05",
      status: "paid",
      items: [
        { productId: "SKU-SAFFRON-50G", quantity: 2 },
        { productId: "SKU-OIL-5L", quantity: 1 },
      ],
    });
    expect(createRes.result.isError).toBeFalsy();
    expect(createRes.result.structuredContent).toMatchObject({
      organizationId: alice.orgId,
      createdByUserId: alice.userId,
      orderId: newOrderId,
      customerId: "CUST-07",
      customerName: "Quetta Bakers",
      lineCount: 2,
      totalUnits: 3,
      orderTotal: 11800,
    });

    const bilalFirstPage = await callTool(bilal.accessToken, 146, "list_orders", {
      limit: 10,
    });
    expect(
      bilalFirstPage.result.structuredContent.orders.some(
        (o: { orderId: string }) => o.orderId === newOrderId,
      ),
    ).toBe(false);
  });

  it("passes the Lesson 19.12 Data Matrix across every table and catches all 3 planted bugs", async () => {
    const testEnv = env as TestEnv;

    // 1. Clean Data Matrix as `stockroom_app` inside `forTenant`
    await forTenant(
      { connectionString: connectorUrl, orgId: alice.orgId },
      async (appClient) => {
        await assertTableDataMatrix(appClient, alice.orgId, bilal.orgId);
      },
    );

    // 2. Fail-closed check outside `forTenant`
    await withPgClient(connectorUrl, async (appClient) => {
      await assertFailsClosedOutsideForTenant(appClient);
      const outsideForTenantOrders = await listOrders(appClient, alice.orgId, {
        limit: 10,
      });
      expect(outsideForTenantOrders.returnedCount).toBe(0);
    });

    const buggyOrdersQueryMissingWhereOrgId = async (client: Client) => {
      return client.query<{ order_id: string; org_id: string }>(
        `SELECT order_id, org_id FROM public.orders ORDER BY order_id ASC`,
      );
    };

    // 3. Bug #3 Part A: Show that the Data Matrix (`stockroom_app` under RLS) CANNOT catch
    //    a query missing `WHERE org_id = $1`, because RLS hides Bilal's rows anyway!
    await forTenant(
      { connectionString: connectorUrl, orgId: alice.orgId },
      async (appClient) => {
        const underRls = await buggyOrdersQueryMissingWhereOrgId(appClient);
        expect(underRls.rows.length).toBeGreaterThan(0);
        expect(underRls.rows.every((r) => r.org_id === alice.orgId)).toBe(true);
      },
    );

    // 4. Plant & catch Bug #1, Bug #2, and Bug #3 (Part B), restoring clean state in `finally`
    //    and re-verifying the Data Matrix afterwards!
    await withPgClient(testEnv.DATABASE_URL, async (ownerClient) => {
      // ---- PLANTED BUG #1: Permissive `WITH CHECK (true)` -> caught by Data Matrix over `stockroom_app`!
      try {
        await ownerClient.query(`
          ALTER POLICY tenant_isolation ON public.categories
            USING (org_id = current_setting('app.tenant_id', true))
            WITH CHECK (true);
        `);

        await expect(
          forTenant(
            { connectionString: connectorUrl, orgId: alice.orgId },
            (appClient) =>
              assertTableDataMatrix(appClient, alice.orgId, bilal.orgId),
          ),
        ).rejects.toThrow(/Data Matrix leak on INSERT public\.categories/);
      } finally {
        await ownerClient.query(`
          ALTER POLICY tenant_isolation ON public.categories
            USING (org_id = current_setting('app.tenant_id', true))
            WITH CHECK (org_id = current_setting('app.tenant_id', true));
        `);
      }

      // ---- PLANTED BUG #2: Query outside `forTenant` when RLS is missing -> caught by fail-closed check!
      try {
        await ownerClient.query(
          `ALTER TABLE public.categories DISABLE ROW LEVEL SECURITY`,
        );
        await expect(
          withPgClient(connectorUrl, (appClient) =>
            assertFailsClosedOutsideForTenant(appClient),
          ),
        ).rejects.toThrow(/Fail-closed check failed on public\.categories/);
      } finally {
        await ownerClient.query(`
          ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
          ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
        `);
      }

      // Confirm that after removing Bug #1 and Bug #2, both the Data Matrix and
      // fail-closed checks pass cleanly again on `stockroom_app`.
      await forTenant(
        { connectionString: connectorUrl, orgId: alice.orgId },
        (appClient) =>
          assertTableDataMatrix(appClient, alice.orgId, bilal.orgId),
      );
      await withPgClient(connectorUrl, (appClient) =>
        assertFailsClosedOutsideForTenant(appClient),
      );

      // ---- PLANTED BUG #3 Part B: Caught by BOTH SQL query audit AND runtime BYPASSRLS check!
      const { auditedClient: buggyAuditClient } = withOrgIdQueryAudit(ownerClient);
      await expect(
        buggyOrdersQueryMissingWhereOrgId(buggyAuditClient),
      ).rejects.toThrow(/missing WHERE org_id filter/);

      const ownerBypassCheck = await ownerClient.query<{ rolbypassrls: boolean }>(
        `SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user`,
      );
      if (ownerBypassCheck.rows[0]?.rolbypassrls) {
        const leakedRes = await buggyOrdersQueryMissingWhereOrgId(ownerClient);
        const distinctOrgs = new Set(leakedRes.rows.map((r) => r.org_id));
        expect(distinctOrgs.has(alice.orgId)).toBe(true);
        expect(distinctOrgs.has(bilal.orgId)).toBe(true);
      }

      // Audit EVERY real tool query function through `withOrgIdQueryAudit` + owner connection
      await ownerClient.query("BEGIN");
      try {
        await ownerClient.query("SELECT set_config('app.tenant_id', $1, true)", [
          alice.orgId,
        ]);
        const { auditedClient, getVerifiedQueryCount } =
          withOrgIdQueryAudit(ownerClient);

        await describeSalesSchema(auditedClient, alice.orgId, true);
        for (const q of BUSINESS_QUESTIONS) {
          const ans = await answerBusinessQuestion(auditedClient, alice.orgId, q, {
            year: 2026,
            limit: 5,
          });
          expect(ans.organizationId).toBe(alice.orgId);
        }
        for (const comp of DESIGN_COMPARISONS) {
          const cmp = await compareDatabaseDesigns(
            auditedClient,
            alice.orgId,
            comp,
          );
          expect(cmp.organizationId).toBe(alice.orgId);
        }
        const page = await listOrders(auditedClient, alice.orgId, { limit: 5 });
        expect(
          page.orders.every((o) => o.customerId !== "CUST-BILAL-ONLY"),
        ).toBe(true);
        for (const dim of ["month", "product", "customer"] as const) {
          const sum = await getSalesSummary(auditedClient, alice.orgId, {
            groupBy: dim,
            year: 2026,
            limit: 5,
          });
          expect(sum.organizationId).toBe(alice.orgId);
        }
        await ownerClient.query("SAVEPOINT audit_create_order_sp");
        const createdAudit = await createOrder(
          auditedClient,
          alice.orgId,
          alice.userId,
          {
            customerId: "CUST-07",
            items: [{ productId: "SKU-SAFFRON-50G", quantity: 1 }],
          },
        );
        expect(createdAudit.organizationId).toBe(alice.orgId);
        await ownerClient.query("ROLLBACK TO SAVEPOINT audit_create_order_sp");

        expect(getVerifiedQueryCount()).toBeGreaterThanOrEqual(25);
      } finally {
        await ownerClient.query("ROLLBACK");
      }
    });
  });
});
