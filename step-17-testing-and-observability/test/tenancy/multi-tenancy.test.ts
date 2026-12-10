import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { closeCompany } from "../../src/company-lifecycle";
import {
  CONNECTOR_ROLE_NAME,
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
  createOrder,
  getOrderById,
  listOrders,
} from "../../src/production-tools";
import {
  assertSqlScopesTenantTables,
  withOrgIdQueryAudit,
} from "../../src/query-guard";
import {
  answerBusinessQuestion,
  compareDatabaseDesigns,
  describeSalesSchema,
  getSalesSummary,
} from "../../src/sales-queries";
import {
  createTenantEnvelope,
  findForbiddenTenantInputKey,
  FORBIDDEN_TENANT_INPUT_KEYS,
  tenantKey,
  tenantKeyPrefix,
  tenantObjectName,
  verifyTenantEnvelope,
} from "../../src/tenant";
import {
  upsertTenantDirectoryEntry,
  withTenantDb,
} from "../../src/tenant-router";

interface TestEnv extends Env {
  TEST_CONNECTOR_PASSWORD: string;
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
}

interface ConnectedTenantSession {
  accessToken: string;
  cookieHeader: string;
  clientId: string;
  userId: string;
  orgId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let idx = 0; idx < bytes.length; idx += 1) {
    binary += String.fromCharCode(bytes[idx]!);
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

function mergeCookies(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const source of [existing, incoming]) {
    if (!source) continue;
    for (const pair of source.split(";")) {
      const trimmed = pair.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        map.set(trimmed.slice(0, eq), trimmed);
      }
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

/**
 * Performs a real OAuth 2.1 + PKCE authorization flow against `exports.default.fetch`.
 * Supports both fresh sign-up/sign-in AND reconnecting with an already-established
 * browser `sessionCookie` (testing the deployed `/consent` company picker without loops).
 */
async function authorizeMcpConnection(options: {
  name?: string;
  email: string;
  password?: string;
  existingAccount?: boolean;
  reuseSessionCookie?: string;
  reuseClientId?: string;
  selectOrgId?: string;
}): Promise<ConnectedTenantSession> {
  const redirectUri = "http://127.0.0.1:54321/oauth/callback";
  let clientId = options.reuseClientId ?? "";

  if (!clientId) {
    const registerRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "Vitest Step 10 Multi-Tenant Client",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    expect(registerRes.status, await registerRes.clone().text()).toBe(201);
    const clientData = (await registerRes.json()) as { client_id: string };
    clientId = clientData.client_id;
  }

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:access");
  authorizeUrl.searchParams.set("state", "state_vitest_step07");
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  let cookieHeader = options.reuseSessionCookie ?? "";
  const authorizeRes = await exports.default.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: {
        host: "localhost",
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(authorizeRes));

  const firstRedirect = new URL(
    authorizeRes.headers.get("location")!,
    "http://localhost",
  );

  let signedConsentQuery = "";
  if (options.reuseSessionCookie) {
    // Reconnecting with an active browser session MUST redirect straight to `/consent`
    // (`selectAccount`) rather than `/login` or looping back to `/authorize`.
    expect(firstRedirect.pathname).toBe("/consent");
    signedConsentQuery = firstRedirect.search.slice(1);
  } else {
    expect(firstRedirect.pathname).toBe("/login");
    const signedLoginQuery = firstRedirect.search.slice(1);
    const authEndpoint = options.existingAccount
      ? "http://localhost/api/auth/sign-in/email"
      : "http://localhost/api/auth/sign-up/email";
    const authBody = options.existingAccount
      ? {
          email: options.email,
          password: options.password!,
          oauth_query: signedLoginQuery,
        }
      : {
          name: options.name ?? "Test User",
          email: options.email,
          password: options.password!,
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
    cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(signRes));
    const signJson = (await signRes.json()) as { url?: string };
    const consentLocation = new URL(signJson.url!, "http://localhost");
    expect(consentLocation.pathname).toBe("/consent");
    signedConsentQuery = consentLocation.search.slice(1);
  }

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
    cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(setActiveRes));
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
  // Confirm zero redirect loops back to `/consent` or `/login`!
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
  const code = callbackUrl.searchParams.get("code");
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
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenJson.access_token);

  return {
    accessToken: tokenJson.access_token,
    cookieHeader,
    clientId,
    userId: String(claims.sub),
    orgId: String(claims.org_id),
  };
}

async function callMcpJsonRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
  );

  const rawText = await res.text();
  if (rawText.startsWith("event:") || rawText.includes("\ndata:")) {
    const dataLine = rawText
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"));
    const parsed = dataLine
      ? (JSON.parse(dataLine.slice("data:".length).trim()) as Record<
          string,
          unknown
        >)
      : {};
    return { status: res.status, body: parsed };
  }

  const parsed = rawText
    ? (JSON.parse(rawText) as Record<string, unknown>)
    : {};
  return { status: res.status, body: parsed };
}

describe("Step 10 — Multi-Tenant Architecture, Scoped Helpers & Cross-Tenant Isolation Suite", () => {
  const testEnv = env as unknown as TestEnv;

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  // =========================================================================
  // 1. UNIT TESTS: Tenant Helpers & Wrangler Configuration
  // =========================================================================

  describe("1. Tenant-scoped helpers (`tenantKey`, `tenantObjectName`, `TenantEnvelope`) & config", () => {
    it("builds deterministic org-prefixed KV keys and rejects malformed or injected segments", () => {
      const ctx = { orgId: "org_alpha_01", userId: "usr_bilal_99" };

      expect(tenantKey(ctx, "settings")).toBe("org:org_alpha_01:settings");
      expect(tenantKey(ctx, "user", ctx.userId, "note", "note_a1b2c3d4")).toBe(
        "org:org_alpha_01:user:usr_bilal_99:note:note_a1b2c3d4",
      );
      expect(tenantKeyPrefix(ctx)).toBe("org:org_alpha_01:");
      expect(tenantKeyPrefix(ctx, "user", ctx.userId, "note")).toBe(
        "org:org_alpha_01:user:usr_bilal_99:note:",
      );

      // Must reject empty parts, colons, path traversal, or whitespace that could cross prefixes
      expect(() => tenantKey(ctx)).toThrow(/at least one key segment/i);
      expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/non-empty/i);
      expect(() => tenantKey({ orgId: "org_a:org_b" }, "settings")).toThrow(
        /colons/i,
      );
      expect(() => tenantKey(ctx, "settings:override")).toThrow(/colons/i);
      expect(() => tenantKey(ctx, "../other")).toThrow(/forbidden/i);
      expect(() => tenantKey(ctx, " settings ")).toThrow(/whitespace/i);
    });

    it("builds Durable Object names and `TenantEnvelope` values strictly from verified context", () => {
      const ctx = {
        orgId: "org_alpha_01",
        userId: "usr_bilal_99",
        requestId: "req_20261206_001",
      };

      expect(tenantObjectName(ctx)).toBe("org:org_alpha_01:user:usr_bilal_99");
      expect(tenantObjectName(ctx, { suffix: "drafts" })).toBe(
        "org:org_alpha_01:user:usr_bilal_99:drafts",
      );
      expect(tenantObjectName(ctx, { scope: "company" })).toBe(
        "org:org_alpha_01",
      );
      expect(
        tenantObjectName(ctx, { scope: "company", suffix: "rate_limit" }),
      ).toBe("org:org_alpha_01:rate_limit");

      const envelope = createTenantEnvelope(ctx);
      expect(envelope).toEqual({
        orgId: "org_alpha_01",
        userId: "usr_bilal_99",
        requestId: "req_20261206_001",
      });
      expect(() =>
        createTenantEnvelope({ ...ctx, requestId: "bad:id" }),
      ).toThrow(/colons/i);
    });

    it("detects forbidden tenant/user input keys and binds isolated Step 10 resources in wrangler.jsonc", () => {
      for (const key of FORBIDDEN_TENANT_INPUT_KEYS) {
        expect(findForbiddenTenantInputKey({ [key]: "org_victim" })).toBe(key);
      }
      expect(
        findForbiddenTenantInputKey({
          items: [{ productId: "SKU-1", orgId: "org_victim" }],
        }),
      ).toBe("orgId");
      expect(
        findForbiddenTenantInputKey({
          customerId: "CUST-01",
          limit: 5,
        }),
      ).toBeNull();

      expect(testEnv.HYPERDRIVE?.connectionString).toBeTruthy();
      expect(testEnv.HYPERDRIVE_ENTERPRISE?.connectionString).toBeTruthy();
      expect(testEnv.TENANT_KV).toBeDefined();
      expect(testEnv.DB).toBeDefined();
    });
  });

  // =========================================================================
  // 2. INPUT BOUNDARY, AUTHORITY, LIFECYCLE, INVITATIONS & RECONNECT PICKER
  // =========================================================================

  describe("2. Token-only tenant resolution, input guards, roles, invitations, switching & closure", () => {
    let adminA: ConnectedTenantSession;
    let adminB: ConnectedTenantSession;

    beforeAll(async () => {
      adminA = await authorizeMcpConnection({
        name: "Ayesha Admin A",
        email: "ayesha-admin-a@company-a.pk",
        password: "Password12345!",
      });
      adminB = await authorizeMcpConnection({
        name: "Bilal Admin B",
        email: "bilal-admin-b@enterprise-b.pk",
        password: "Password12345!",
      });

      // Upgrade Company B in D1 `tenants` to the `enterprise` tier (`HYPERDRIVE_ENTERPRISE`).
      await upsertTenantDirectoryEntry(testEnv.DB, {
        orgId: adminB.orgId,
        tier: "enterprise",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      });
    });

    it("exposes zero `org_id`/`user_id` inputs and no `switch_company` tool, and rejects injected company arguments", async () => {
      const toolsRes = await callMcpJsonRpc(adminA.accessToken, "tools/list");
      expect(toolsRes.status).toBe(200);
      const tools = (
        toolsRes.body.result as {
          tools: Array<{
            name: string;
            inputSchema: {
              properties?: Record<string, unknown>;
              additionalProperties?: boolean;
            };
            annotations?: Record<string, unknown>;
          }>;
        }
      ).tools;

      expect(tools.length).toBe(30);
      const toolNames = tools.map((t) => t.name);
      expect(toolNames).not.toContain("switch_company");
      expect(toolNames).toEqual(
        expect.arrayContaining([
          "list_my_companies",
          "get_company_settings",
          "update_company_settings",
          "update_company_playbook",
          "invite_member",
          "remove_member",
          "list_orders",
          "get_order",
          "get_sales_summary",
          "open_order_form",
          "create_order",
          "add_to_draft",
          "view_draft",
          "clear_draft",
          "submit_draft",
          "search_sales_policy",
          "find_products",
          "add_policy_document",
          "bulk_import_orders",
          "get_import_status",
          "start_sales_report",
          "get_report_status",
          "approve_report",
        ]),
      );

      for (const tool of tools) {
        expect(tool.annotations?.title, `${tool.name} missing title`).toBeTruthy();
        expect(
          typeof tool.annotations?.readOnlyHint,
          `${tool.name} missing readOnlyHint`,
        ).toBe("boolean");
        expect(
          typeof tool.annotations?.destructiveHint,
          `${tool.name} missing destructiveHint`,
        ).toBe("boolean");

        const propKeys = Object.keys(tool.inputSchema.properties ?? {});
        for (const prop of propKeys) {
          expect(
            FORBIDDEN_TENANT_INPUT_KEYS.includes(
              prop.toLowerCase() as (typeof FORBIDDEN_TENANT_INPUT_KEYS)[number],
            ),
            `Tool "${tool.name}" must never accept "${prop}"`,
          ).toBe(false);
        }
      }

      const promptsRes = await callMcpJsonRpc(
        adminA.accessToken,
        "prompts/list",
      );
      const prompts = (
        promptsRes.body.result as {
          prompts: Array<{
            name: string;
            arguments?: Array<{ name: string }>;
          }>;
        }
      ).prompts;
      expect(prompts.length).toBeGreaterThanOrEqual(2);
      for (const p of prompts) {
        for (const arg of p.arguments ?? []) {
          expect(
            FORBIDDEN_TENANT_INPUT_KEYS.includes(
              arg.name.toLowerCase() as (typeof FORBIDDEN_TENANT_INPUT_KEYS)[number],
            ),
          ).toBe(false);
        }
      }

      // Attempting to pass `org_id`, `orgId`, or `user_id` naming Company B MUST fail!
      const injectedToolCall = await callMcpJsonRpc(
        adminA.accessToken,
        "tools/call",
        {
          name: "list_orders",
          arguments: { limit: 5, org_id: adminB.orgId },
        },
      );
      const toolResult = injectedToolCall.body.result as {
        isError?: boolean;
        content?: Array<{ text: string }>;
      };
      expect(toolResult.isError).toBe(true);
      expect(toolResult.content?.[0]?.text).toMatch(/Forbidden input parameter "org_id"/i);

      const injectedPromptCall = await callMcpJsonRpc(
        adminA.accessToken,
        "prompts/get",
        {
          name: "executive_sales_briefing",
          arguments: { period: "2026", orgId: adminB.orgId },
        },
      );
      expect(injectedPromptCall.body.error).toBeDefined();
    });

    it("enforces invitation email verification, member 403 restrictions, live admin demotion, and immediate member removal", async () => {
      // 1. Admin A invites `sara@company-a.pk` as `member`.
      const inviteCall = await callMcpJsonRpc(
        adminA.accessToken,
        "tools/call",
        {
          name: "invite_member",
          arguments: { email: "sara@company-a.pk", role: "member" },
        },
      );
      const inviteStructured = (
        inviteCall.body.result as {
          isError?: boolean;
          structuredContent: { invitationId: string; acceptUrl: string };
        }
      ).structuredContent;
      expect(inviteStructured.invitationId.length).toBeGreaterThan(0);

      // 2. Unauthenticated POST to `/accept-invitation` is refused (401).
      const unauthAccept = await exports.default.fetch(
        new Request("http://localhost/accept-invitation", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            "content-type": "application/json",
          },
          body: JSON.stringify({ invitationId: inviteStructured.invitationId }),
        }),
      );
      expect(unauthAccept.status).toBe(401);

      // 3. Wrong-email signed-in user (`bilal-admin-b@enterprise-b.pk`) cannot accept Sara's invite (403).
      await testEnv.DB.prepare(
        `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`,
      )
        .bind(adminB.userId)
        .run();

      const wrongEmailAccept = await exports.default.fetch(
        new Request("http://localhost/accept-invitation", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            cookie: adminB.cookieHeader,
            "content-type": "application/json",
          },
          body: JSON.stringify({ invitationId: inviteStructured.invitationId }),
        }),
      );
      expect(wrongEmailAccept.status).toBe(403);

      // 4. Sara signs up with `sara@company-a.pk` (unverified self-signup: emailVerified = 0).
      //    Accepting before email verification MUST fail with 403 (documented TENANCY.md limit).
      const saraPersonal = await authorizeMcpConnection({
        name: "Sara Rep",
        email: "sara@company-a.pk",
        password: "Password12345!",
      });

      const unverifiedAccept = await exports.default.fetch(
        new Request("http://localhost/accept-invitation", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            cookie: saraPersonal.cookieHeader,
            "content-type": "application/json",
          },
          body: JSON.stringify({ invitationId: inviteStructured.invitationId }),
        }),
      );
      expect(unverifiedAccept.status).toBe(403);
      const unverifiedJson = (await unverifiedAccept.json()) as {
        message: string;
      };
      expect(unverifiedJson.message).toMatch(/verified email/i);

      // 5. Once Sara's email is verified (`emailVerified = 1`), `/accept-invitation` succeeds (200).
      await testEnv.DB.prepare(
        `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`,
      )
        .bind(saraPersonal.userId)
        .run();

      const verifiedAccept = await exports.default.fetch(
        new Request("http://localhost/accept-invitation", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            cookie: saraPersonal.cookieHeader,
            "content-type": "application/json",
          },
          body: JSON.stringify({ invitationId: inviteStructured.invitationId }),
        }),
      );
      expect(verifiedAccept.status).toBe(200);

      // 6. Sara reconnects using her existing session cookie and selects Company A!
      const saraInCompanyA = await authorizeMcpConnection({
        email: "sara@company-a.pk",
        reuseSessionCookie: saraPersonal.cookieHeader,
        reuseClientId: saraPersonal.clientId,
        selectOrgId: adminA.orgId,
      });
      expect(saraInCompanyA.orgId).toBe(adminA.orgId);

      // 7. As a `member`, Sara is refused (403) on all four admin-only tools!
      for (const adminTool of [
        { name: "update_company_settings", args: { currency: "USD" } },
        { name: "list_company_members", args: {} },
        {
          name: "invite_member",
          args: { email: "intruder@company-a.pk", role: "member" },
        },
        {
          name: "remove_member",
          args: { email: "ayesha-admin-a@company-a.pk" },
        },
      ]) {
        const res = await callMcpJsonRpc(
          saraInCompanyA.accessToken,
          "tools/call",
          {
            name: adminTool.name,
            arguments: adminTool.args,
          },
        );
        const toolOut = res.body.result as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        expect(toolOut.isError, `${adminTool.name} should refuse member`).toBe(
          true,
        );
        expect(toolOut.content[0]!.text).toContain("403 Forbidden");
      }

      // 8. Promote Sara to `admin` in D1, verify she can call `list_company_members`,
      //    then demote her back to `member` in D1 — her SAME token must lose admin access on the next call!
      await testEnv.DB.prepare(
        `UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ? AND "userId" = ?`,
      )
        .bind(adminA.orgId, saraInCompanyA.userId)
        .run();

      const promotedCheck = await callMcpJsonRpc(
        saraInCompanyA.accessToken,
        "tools/call",
        { name: "list_company_members", arguments: {} },
      );
      expect(
        (promotedCheck.body.result as { isError?: boolean }).isError,
      ).toBeUndefined();

      await testEnv.DB.prepare(
        `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
      )
        .bind(adminA.orgId, saraInCompanyA.userId)
        .run();

      const demotedCheck = await callMcpJsonRpc(
        saraInCompanyA.accessToken,
        "tools/call",
        { name: "list_company_members", arguments: {} },
      );
      expect(
        (demotedCheck.body.result as { isError?: boolean }).isError,
      ).toBe(true);

      // 9. `TenantEnvelope` runtime verification passes while Sara is a member, and fails once removed!
      const saraEnvelope = createTenantEnvelope({
        orgId: adminA.orgId,
        userId: saraInCompanyA.userId,
        requestId: "req_bg_import_01",
      });
      const beforeRemovalCtx = await verifyTenantEnvelope(
        testEnv.DB,
        saraEnvelope,
      );
      expect(beforeRemovalCtx?.role).toBe("member");

      // 10. Admin A removes Sara via `remove_member` -> Sara's existing token fails `/mcp` with 403 immediately!
      const removeRes = await callMcpJsonRpc(
        adminA.accessToken,
        "tools/call",
        {
          name: "remove_member",
          arguments: { email: "sara@company-a.pk" },
        },
      );
      expect(
        (removeRes.body.result as { isError?: boolean }).isError,
      ).toBe(true);
      const confirmationText = String(
        ((removeRes.body.result as { content?: Array<{ text?: string }> })
          .content?.[0]?.text ?? ""),
      );
      const confirmationToken =
        confirmationText.match(/confirmationToken=([^\s]+)/)?.[1];
      expect(confirmationToken).toBeTruthy();
      const confirmedRemoveRes = await callMcpJsonRpc(
        adminA.accessToken,
        "tools/call",
        {
          name: "remove_member",
          arguments: {
            email: "sara@company-a.pk",
            confirmationToken,
          },
        },
      );
      expect(
        (confirmedRemoveRes.body.result as { isError?: boolean }).isError,
      ).toBeUndefined();

      const afterRemovalMcp = await callMcpJsonRpc(
        saraInCompanyA.accessToken,
        "tools/call",
        { name: "list_my_companies", arguments: {} },
      );
      expect(afterRemovalMcp.status).toBe(403);
      expect(await verifyTenantEnvelope(testEnv.DB, saraEnvelope)).toBeNull();
    });

    it("blocks switching to a company you do not belong to, supports loop-free multi-company reconnects, and enforces company closure", async () => {
      // 1. Admin A tries to set active organization to Company B (which Admin A does NOT belong to) -> refused!
      const unauthorizedSwitch = await exports.default.fetch(
        new Request("http://localhost/api/auth/organization/set-active", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            cookie: adminA.cookieHeader,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ organizationId: adminB.orgId }),
        }),
      );
      expect(unauthorizedSwitch.ok).toBe(false);

      // 2. Multi-company user belongs to BOTH Company A (`shared`) and Company B (`enterprise`).
      //    Reconnects twice reusing the exact same session cookie, picking A -> B -> A without loops!
      await testEnv.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES ('mem_dual_a_in_b', ?, ?, 'member', ?)`,
      )
        .bind(adminB.orgId, adminA.userId, new Date().toISOString())
        .run();

      const tokenForB = await authorizeMcpConnection({
        email: "ayesha-admin-a@company-a.pk",
        reuseSessionCookie: adminA.cookieHeader,
        reuseClientId: adminA.clientId,
        selectOrgId: adminB.orgId,
      });
      expect(tokenForB.orgId).toBe(adminB.orgId);

      const companiesFromB = await callMcpJsonRpc(
        tokenForB.accessToken,
        "tools/call",
        { name: "list_my_companies", arguments: {} },
      );
      const listOut = (
        companiesFromB.body.result as {
          structuredContent: {
            currentOrganizationId: string;
            currentTier: string;
            companies: Array<{ organizationId: string; tier: string }>;
          };
        }
      ).structuredContent;
      expect(listOut.currentOrganizationId).toBe(adminB.orgId);
      expect(listOut.currentTier).toBe("enterprise");
      expect(listOut.companies.length).toBeGreaterThanOrEqual(2);

      const tokenBackToA = await authorizeMcpConnection({
        email: "ayesha-admin-a@company-a.pk",
        reuseSessionCookie: tokenForB.cookieHeader,
        reuseClientId: tokenForB.clientId,
        selectOrgId: adminA.orgId,
      });
      expect(tokenBackToA.orgId).toBe(adminA.orgId);

      // Clean up temporary dual membership so Admin A stays solely in Company A for Suite 3.
      await testEnv.DB.prepare(`DELETE FROM "member" WHERE "id" = 'mem_dual_a_in_b'`)
        .run();

      // 3. Per-company OIDC SSO (`ssoProvider`) links an IdP domain directly to Company B's `organizationId`.
      await testEnv.DB.prepare(
        `INSERT INTO "ssoProvider" ("id", "issuer", "oidcConfig", "userId", "providerId", "organizationId", "domain")
         VALUES ('sso_ent_b', 'https://idp.enterprise-b.pk', ?, ?, 'enterprise-b-oidc', ?, 'enterprise-b.pk')`,
      )
        .bind(
          JSON.stringify({
            issuer: "https://idp.enterprise-b.pk",
            clientId: "stockroom-ent-b",
            clientSecret: "demo-secret-not-real",
            discoveryEndpoint:
              "https://idp.enterprise-b.pk/.well-known/openid-configuration",
            authorizationEndpoint: "https://idp.enterprise-b.pk/authorize",
            tokenEndpoint: "https://idp.enterprise-b.pk/token",
            jwksEndpoint: "https://idp.enterprise-b.pk/jwks",
            pkce: true,
          }),
          adminB.userId,
          adminB.orgId,
        )
        .run();

      const ssoSignInRes = await exports.default.fetch(
        new Request("http://localhost/api/auth/sign-in/sso", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            email: "staff@enterprise-b.pk",
            callbackURL: "http://localhost/consent",
          }),
        }),
      );
      expect(ssoSignInRes.status).toBe(200);
      const ssoRedirect = (await ssoSignInRes.json()) as { url: string };
      expect(ssoRedirect.url).toContain("https://idp.enterprise-b.pk/authorize");

      // 4. Closing a company (`closeCompany`) purges KV keys and invalidates live tokens immediately.
      const closingAdmin = await authorizeMcpConnection({
        name: "Closing Co Admin",
        email: "closing@sunset.pk",
        password: "Password12345!",
      });
      await callMcpJsonRpc(closingAdmin.accessToken, "tools/call", {
        name: "create_note",
        arguments: {
          account: "Sunset Client",
          title: "Final note",
          body: "Must be purged when company closes.",
        },
      });

      const closeResult = await closeCompany(
        testEnv.DB,
        testEnv.TENANT_KV,
        closingAdmin.orgId,
      );
      expect(closeResult.deletedKvKeys).toBeGreaterThanOrEqual(1);

      const remainingKv = await testEnv.TENANT_KV.list({
        prefix: tenantKeyPrefix({ orgId: closingAdmin.orgId }),
      });
      expect(remainingKv.keys.length).toBe(0);

      const postCloseCall = await callMcpJsonRpc(
        closingAdmin.accessToken,
        "tools/call",
        { name: "list_my_companies", arguments: {} },
      );
      expect(postCloseCall.status).toBe(403);
    });
  });

  // =========================================================================
  // 3. CROSS-TENANT DATABASE, KV, RESOURCE, PROMPT & PLANTED-BUG SUITE
  // =========================================================================

  describe.skipIf(isPlaceholderPostgresUrl(testEnv.DATABASE_URL))(
    "3. Cross-tenant isolation across Shared (`neondb`) and Dedicated Enterprise (`stockroom_enterprise`) databases",
    () => {
      let companyA: ConnectedTenantSession; // Shared tier on `neondb`
      let companyA2: ConnectedTenantSession; // Second Shared-tier company on the SAME `neondb`!
      let companyB: ConnectedTenantSession; // Enterprise tier on dedicated `stockroom_enterprise`!
      let noteIdA = "";
      let noteIdB = "";

      beforeAll(async () => {
        // 1. Ensure the dedicated enterprise database exists and apply all numbered migrations (`0001`–`0007`) to BOTH databases!
        await ensureDatabaseExists(
          testEnv.DATABASE_URL!,
          DEDICATED_ENTERPRISE_DB_NAME,
        );

        const summaries = await migrateAllTenantDatabases(
          [
            {
              label: "shared-tier test db",
              binding: "HYPERDRIVE",
              ownerConnectionString: testEnv.DATABASE_URL!,
            },
            {
              label: "enterprise-tier dedicated test db",
              binding: "HYPERDRIVE_ENTERPRISE",
              ownerConnectionString: testEnv.ENTERPRISE_DATABASE_URL!,
            },
          ],
          testEnv.TEST_NEON_MIGRATIONS,
          testEnv.TEST_CONNECTOR_PASSWORD,
        );
        expect(summaries).toHaveLength(2);
        expect(summaries[0]!.databaseName).not.toBe(summaries[1]!.databaseName);
        expect(summaries[1]!.databaseName).toBe(DEDICATED_ENTERPRISE_DB_NAME);

        // 2. Authenticate three independent companies via real OAuth 2.1 + PKCE:
        //    - Company A (`shared` -> `HYPERDRIVE` -> `neondb`)
        //    - Company A2 (`shared` -> `HYPERDRIVE` -> `neondb`, co-located neighbour!)
        //    - Company B (`enterprise` -> `HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`)
        companyA = await authorizeMcpConnection({
          name: "Tariq Shared A",
          email: "tariq@shared-dist-a.pk",
          password: "Password12345!",
        });
        companyA2 = await authorizeMcpConnection({
          name: "Zain Shared A2",
          email: "zain@shared-dist-a2.pk",
          password: "Password12345!",
        });
        companyB = await authorizeMcpConnection({
          name: "Nadia Enterprise B",
          email: "nadia@enterprise-retail-b.pk",
          password: "Password12345!",
        });

        await upsertTenantDirectoryEntry(testEnv.DB, {
          orgId: companyB.orgId,
          tier: "enterprise",
          databaseBinding: "HYPERDRIVE_ENTERPRISE",
        });

        // 3. Seed Company A and Company A2 in `neondb`, and Company B ONLY in `stockroom_enterprise`!
        await withPgClient(testEnv.DATABASE_URL, async (client) => {
          await seedCompanyFromDemo(client, companyA.orgId, {
            currency: "PKR",
            fiscalYearStart: "July",
            salesThreshold: 100_000,
          });
          await seedCompanyFromDemo(client, companyA2.orgId, {
            currency: "AED",
            fiscalYearStart: "April",
            salesThreshold: 180_000,
          });
        });

        await withPgClient(testEnv.ENTERPRISE_DATABASE_URL, async (client) => {
          await seedCompanyFromDemo(client, companyB.orgId, {
            currency: "USD",
            fiscalYearStart: "January",
            salesThreshold: 500_000,
          });
        });
      });

      it("verifies `stockroom_app` (`NOBYPASSRLS`) and forced RLS across BOTH shared and dedicated databases", async () => {
        for (const connUrl of [
          testEnv.APP_DATABASE_URL,
          testEnv.APP_ENTERPRISE_DATABASE_URL,
        ]) {
          await withPgClient(connUrl, async (client) => {
            const roleRes = await client.query<{
              rolname: string;
              rolsuper: boolean;
              rolbypassrls: boolean;
            }>(
              `SELECT rolname, rolsuper, rolbypassrls
               FROM pg_catalog.pg_roles
               WHERE rolname = current_user`,
            );
            expect(roleRes.rows[0]).toEqual({
              rolname: CONNECTOR_ROLE_NAME,
              rolsuper: false,
              rolbypassrls: false,
            });

            // Without `set_config('app.tenant_id', ...)`, forced RLS fails closed (0 rows).
            const unopedOrders = await client.query(
              "SELECT count(*)::int AS cnt FROM public.orders",
            );
            expect(unopedOrders.rows[0]?.cnt).toBe(0);

            const rlsRes = await client.query<{
              relname: string;
              relrowsecurity: boolean;
              relforcerowsecurity: boolean;
            }>(
              `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public'
                 AND c.relname IN ('categories', 'customers', 'products', 'orders', 'order_items', 'company_settings')`,
            );
            expect(rlsRes.rows).toHaveLength(6);
            for (const tbl of rlsRes.rows) {
              expect(tbl.relrowsecurity).toBe(true);
              expect(tbl.relforcerowsecurity).toBe(true);
            }
          });
        }
      });

      it("routes shared companies to `neondb` and the enterprise company to `stockroom_enterprise` behind tier-blind tools", async () => {
        const schemaA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          { name: "describe_schema", arguments: { includeStaging: false } },
        );
        const outA = (
          schemaA.body.result as {
            structuredContent: { organizationId: string; databaseName: string };
          }
        ).structuredContent;
        expect(outA.organizationId).toBe(companyA.orgId);

        const schemaB = await callMcpJsonRpc(
          companyB.accessToken,
          "tools/call",
          { name: "describe_schema", arguments: { includeStaging: false } },
        );
        const outB = (
          schemaB.body.result as {
            structuredContent: { organizationId: string; databaseName: string };
          }
        ).structuredContent;
        expect(outB.organizationId).toBe(companyB.orgId);
        expect(outB.databaseName).toBe(DEDICATED_ENTERPRISE_DB_NAME);
        expect(outA.databaseName).not.toBe(outB.databaseName);
      });

      it("blocks cross-tenant access on every tool, guessed order ID, resource URI, KV cache key, and prompt", async () => {
        // 1. Each company creates a uniquely identifiable order and KV account note!
        const createOrderA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          {
            name: "create_order",
            arguments: {
              customerId: "CUST-01",
              orderId: "ORD-SHARED-A-777",
              orderDate: "2026-12-03",
              status: "paid",
              items: [{ productId: "SKU-OIL-5L", quantity: 3 }],
            },
          },
        );
        expect(
          (createOrderA.body.result as { isError?: boolean }).isError,
        ).toBeUndefined();

        const createOrderA2 = await callMcpJsonRpc(
          companyA2.accessToken,
          "tools/call",
          {
            name: "create_order",
            arguments: {
              customerId: "CUST-01",
              orderId: "ORD-SHARED-A2-888",
              orderDate: "2026-12-03",
              status: "paid",
              items: [{ productId: "SKU-OIL-5L", quantity: 5 }],
            },
          },
        );
        expect(
          (createOrderA2.body.result as { isError?: boolean }).isError,
        ).toBeUndefined();

        const createOrderB = await callMcpJsonRpc(
          companyB.accessToken,
          "tools/call",
          {
            name: "create_order",
            arguments: {
              customerId: "CUST-02",
              orderId: "ORD-ENT-B-999",
              orderDate: "2026-12-04",
              status: "shipped",
              items: [{ productId: "SKU-RICE-25KG", quantity: 10 }],
            },
          },
        );
        expect(
          (createOrderB.body.result as { isError?: boolean }).isError,
        ).toBeUndefined();

        // 2. Company A tries to read Company B's order (`ORD-ENT-B-999`) AND shared-neighbour Company A2's order (`ORD-SHARED-A2-888`) via `get_order` AND `order://` resource!
        for (const foreignOrderId of ["ORD-ENT-B-999", "ORD-SHARED-A2-888"]) {
          const guessedTool = await callMcpJsonRpc(
            companyA.accessToken,
            "tools/call",
            {
              name: "get_order",
              arguments: { orderId: foreignOrderId },
            },
          );
          const guessedOut = guessedTool.body.result as {
            isError?: boolean;
            content: Array<{ text: string }>;
          };
          expect(guessedOut.isError).toBe(true);
          expect(guessedOut.content[0]!.text).toContain("was not found");

          const guessedResource = await callMcpJsonRpc(
            companyA.accessToken,
            "resources/read",
            { uri: `order://${foreignOrderId}` },
          );
          expect(guessedResource.body.error).toBeDefined();
        }

        // Conversely, Company B (`enterprise`) cannot read Company A's (`shared`) order!
        const bReadsA = await callMcpJsonRpc(
          companyB.accessToken,
          "tools/call",
          { name: "get_order", arguments: { orderId: "ORD-SHARED-A-777" } },
        );
        expect((bReadsA.body.result as { isError?: boolean }).isError).toBe(
          true,
        );

        // `list_orders` for Company A sees `ORD-SHARED-A-777` and NEVER `ORD-SHARED-A2-888` or `ORD-ENT-B-999`.
        const listA = await callMcpJsonRpc(companyA.accessToken, "tools/call", {
          name: "list_orders",
          arguments: { limit: 25 },
        });
        const ordersA = (
          listA.body.result as {
            structuredContent: { orders: Array<{ orderId: string }> };
          }
        ).structuredContent.orders.map((o) => o.orderId);
        expect(ordersA).toContain("ORD-SHARED-A-777");
        expect(ordersA).not.toContain("ORD-SHARED-A2-888");
        expect(ordersA).not.toContain("ORD-ENT-B-999");

        // 3. KV Notes & `note://{id}` Resource Isolation:
        const noteResA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          {
            name: "create_note",
            arguments: {
              account: "Karachi Mart",
              title: "A-only pricing",
              body: "Confidential discount for Company A.",
            },
          },
        );
        noteIdA = (
          noteResA.body.result as {
            structuredContent: { note: { id: string } };
          }
        ).structuredContent.note.id;

        const noteResB = await callMcpJsonRpc(
          companyB.accessToken,
          "tools/call",
          {
            name: "create_note",
            arguments: {
              account: "Indus Flagship",
              title: "Enterprise contract",
              body: "Top-secret enterprise terms for Company B.",
            },
          },
        );
        noteIdB = (
          noteResB.body.result as {
            structuredContent: { note: { id: string } };
          }
        ).structuredContent.note.id;

        const aGuessesNoteB = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          { name: "get_note", arguments: { id: noteIdB } },
        );
        expect(
          (aGuessesNoteB.body.result as { isError?: boolean }).isError,
        ).toBe(true);

        const aReadsNoteResourceB = await callMcpJsonRpc(
          companyA.accessToken,
          "resources/read",
          { uri: `note://${noteIdB}` },
        );
        expect(aReadsNoteResourceB.body.error).toBeDefined();

        const listResourcesA = await callMcpJsonRpc(
          companyA.accessToken,
          "resources/list",
        );
        const urisA = (
          listResourcesA.body.result as {
            resources: Array<{ uri: string }>;
          }
        ).resources.map((r) => r.uri);
        expect(urisA).toContain(`note://${noteIdA}`);
        expect(urisA).not.toContain(`note://${noteIdB}`);
        expect(urisA).not.toContain("order://ORD-ENT-B-999");
        expect(urisA).not.toContain("order://ORD-SHARED-A2-888");

        // 4. Company Settings KV Cache (`org:<orgId>:settings`) + Cache Eviction on Update:
        const firstSettingsA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          { name: "get_company_settings", arguments: {} },
        );
        const firstSettingsOutA = (
          firstSettingsA.body.result as {
            structuredContent: {
              currency: string;
              cacheKey: string;
              cacheStatus: string;
            };
          }
        ).structuredContent;
        expect(firstSettingsOutA.cacheKey).toBe(
          `org:${companyA.orgId}:settings`,
        );
        expect(firstSettingsOutA.cacheStatus).toBe("miss");
        expect(firstSettingsOutA.currency).toBe("PKR");

        // Second read hits Workers KV!
        const secondSettingsA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          { name: "get_company_settings", arguments: {} },
        );
        expect(
          (
            secondSettingsA.body.result as {
              structuredContent: { cacheStatus: string };
            }
          ).structuredContent.cacheStatus,
        ).toBe("hit");

        // Populate Company B's KV cache too, then update Company A's settings and confirm ONLY Company A's KV key was cleared!
        await callMcpJsonRpc(companyB.accessToken, "tools/call", {
          name: "get_company_settings",
          arguments: {},
        });
        expect(
          await testEnv.TENANT_KV.get(`org:${companyB.orgId}:settings`),
        ).not.toBeNull();

        const updateA = await callMcpJsonRpc(
          companyA.accessToken,
          "tools/call",
          {
            name: "update_company_settings",
            arguments: {
              currency: "GBP",
              fiscalYearStart: "April",
              salesThreshold: 225_000,
            },
          },
        );
        expect(
          (updateA.body.result as { isError?: boolean }).isError,
        ).toBeUndefined();

        // KV cache for A must be cleared immediately after update, while B's KV cache remains intact!
        expect(
          await testEnv.TENANT_KV.get(`org:${companyA.orgId}:settings`),
        ).toBeNull();
        expect(
          await testEnv.TENANT_KV.get(`org:${companyB.orgId}:settings`),
        ).not.toBeNull();

        // Reading `stockroom://company/settings` resource for B still returns USD / January / 500,000 (zero cross-contamination)!
        const settingsResourceB = await callMcpJsonRpc(
          companyB.accessToken,
          "resources/read",
          { uri: "stockroom://company/settings" },
        );
        const parsedResourceB = JSON.parse(
          (
            settingsResourceB.body.result as {
              contents: Array<{ text: string }>;
            }
          ).contents[0]!.text,
        ) as { organizationId: string; currency: string; salesThreshold: number };
        expect(parsedResourceB.organizationId).toBe(companyB.orgId);
        expect(parsedResourceB.currency).toBe("USD");
        expect(parsedResourceB.salesThreshold).toBe(500_000);

        // 5. Prompt scoping: `executive_sales_briefing` for Company A names only Company A, never Company B.
        const promptA = await callMcpJsonRpc(
          companyA.accessToken,
          "prompts/get",
          {
            name: "executive_sales_briefing",
            arguments: { period: "Q4 2026" },
          },
        );
        const promptTextA = JSON.stringify(promptA.body.result);
        expect(promptTextA).not.toContain(companyB.orgId);
        expect(promptTextA).not.toContain("Nadia Enterprise B");
      });

      it("catches a planted WHERE-less SQL bug: forced RLS blocks data leaks at runtime AND `withOrgIdQueryAudit` fails the query", async () => {
        // 1. Planted bug inside `withTenantDb` for Company A (`shared` tier on `neondb`, where Company A2 & demo rows also live!):
        //    Run `SELECT org_id, order_id FROM public.orders` with NO `WHERE` clause!
        //    PostgreSQL forced RLS (`stockroom_app` `NOBYPASSRLS`) MUST still restrict every row to `companyA.orgId`!
        const leakedIntoA = await withTenantDb(
          testEnv,
          {
            orgId: companyA.orgId,
            tier: "shared",
            databaseBinding: "HYPERDRIVE",
          },
          async (client) => {
            const res = await client.query<{ org_id: string; order_id: string }>(
              "SELECT org_id, order_id FROM public.orders",
            );
            return res.rows;
          },
        );
        expect(leakedIntoA.length).toBeGreaterThan(0);
        expect(leakedIntoA.every((r) => r.org_id === companyA.orgId)).toBe(true);
        expect(
          leakedIntoA.some((r) => r.order_id === "ORD-SHARED-A2-888"),
        ).toBe(false);

        // 2. Same planted `WHERE`-less query for Company B (`enterprise` tier on `stockroom_enterprise`):
        const leakedIntoB = await withTenantDb(
          testEnv,
          {
            orgId: companyB.orgId,
            tier: "enterprise",
            databaseBinding: "HYPERDRIVE_ENTERPRISE",
          },
          async (client) => {
            const res = await client.query<{ org_id: string; order_id: string }>(
              "SELECT org_id, order_id FROM public.orders",
            );
            return res.rows;
          },
        );
        expect(leakedIntoB.length).toBeGreaterThan(0);
        expect(leakedIntoB.every((r) => r.org_id === companyB.orgId)).toBe(true);
        expect(
          leakedIntoB.some((r) => r.order_id === "ORD-SHARED-A-777"),
        ).toBe(false);

        // 3. Defense-in-depth SQL audit (`assertSqlScopesTenantTables` + `withOrgIdQueryAudit`):
        //    Fails on the planted `WHERE`-less query, and passes across every real query function!
        expect(() =>
          assertSqlScopesTenantTables(
            "SELECT org_id, order_id FROM public.orders",
          ),
        ).toThrow(/missing WHERE org_id filter/i);

        expect(() =>
          assertSqlScopesTenantTables(
            "SELECT currency FROM public.company_settings",
          ),
        ).toThrow(/missing WHERE org_id filter/i);

        await withTenantDb(
          testEnv,
          {
            orgId: companyA.orgId,
            tier: "shared",
            databaseBinding: "HYPERDRIVE",
          },
          async (rawClient) => {
            const { auditedClient, getVerifiedQueryCount } =
              withOrgIdQueryAudit(rawClient);
            await listOrders(auditedClient, companyA.orgId, { limit: 5 });
            await getOrderById(
              auditedClient,
              companyA.orgId,
              "ORD-SHARED-A-777",
            );
            await getSalesSummary(auditedClient, companyA.orgId, {
              groupBy: "month",
              limit: 6,
            });
            await describeSalesSchema(auditedClient, companyA.orgId, false);
            await answerBusinessQuestion(
              auditedClient,
              companyA.orgId,
              "top_products_by_revenue",
              { limit: 5 },
            );
            await compareDatabaseDesigns(
              auditedClient,
              companyA.orgId,
              "customer_cities",
            );
            expect(getVerifiedQueryCount()).toBeGreaterThanOrEqual(8);
          },
        );
      });
    },
  );
});
