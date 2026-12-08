import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEDICATED_ENTERPRISE_DB_NAME,
  forTenant,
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
  assertEmbeddingDimensions,
  createTestEmbedder,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  toPgVector,
} from "../../src/embeddings";
import { PRODUCT_DESCRIPTIONS } from "../../src/policy-data";
import { setProductDescriptionEmbedding } from "../../src/policy-search";
import {
  MAX_DOCUMENT_CHARS,
  PolicyDocumentError,
  splitPolicyDocument,
} from "../../src/policy-text";
import { upsertTenantDirectoryEntry } from "../../src/tenant-router";

interface TestEnv extends Env {
  TEST_CONNECTOR_PASSWORD: string;
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
}

interface ConnectedSession {
  accessToken: string;
  cookieHeader: string;
  clientId: string;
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
        client_name: "Vitest Step 10 Search Client",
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
  authorizeUrl.searchParams.set("state", "state_vitest_step10");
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
  expect(signRes.status, await signRes.clone().text()).toBe(200);
  cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(signRes));
  const signJson = (await signRes.json()) as { url?: string };
  const consentLocation = new URL(signJson.url!, "http://localhost");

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
        oauth_query: consentLocation.search.slice(1),
      }),
    }),
  );
  expect(consentRes.status).toBe(200);
  const { url: cb } = (await consentRes.json()) as { url: string };
  const code = new URL(cb).searchParams.get("code")!;

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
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
  const { access_token: accessToken } = (await tokenRes.json()) as {
    access_token: string;
  };
  const claims = decodeJwtPayload(accessToken);
  return {
    accessToken,
    cookieHeader,
    clientId,
    userId: String(claims.sub),
    orgId: String(claims.org_id),
  };
}

async function callMcpTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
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
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const raw = await res.text();
  if (raw.startsWith("event:") || raw.includes("\ndata:")) {
    const dataLine = raw.split(/\r?\n/).find((l) => l.startsWith("data:"));
    return JSON.parse(dataLine!.slice("data:".length).trim()) as Record<
      string,
      unknown
    >;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("Step 10 — Semantic Search with pgvector: Cite or Abstain", () => {
  const testEnv = env as unknown as TestEnv;

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  describe("1. Unit tests: embeddings validation, deterministic test embedder, and policy splitter", () => {
    it("enforces 1,024-dimension vectors and rejects mismatched or non-numeric embeddings", () => {
      const valid = [new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01)];
      expect(assertEmbeddingDimensions(valid, 1)).toHaveLength(1);

      expect(() =>
        assertEmbeddingDimensions([new Array<number>(768).fill(0.01)], 1),
      ).toThrow(EmbeddingError);
      expect(() =>
        assertEmbeddingDimensions(
          [
            [
              ...new Array<number>(EMBEDDING_DIMENSIONS - 1).fill(0.01),
              Number.NaN,
            ],
          ],
          1,
        ),
      ).toThrow(EmbeddingError);
      expect(() => toPgVector([0.1, 0.2])).toThrow(EmbeddingError);
    });

    it("produces deterministic 1,024-dimension unit vectors in test mode", async () => {
      const embedder = createTestEmbedder();
      const [v1, v2] = await embedder.embed([
        "Can I give a 15% discount to a new customer?",
        "Can I give a 15% discount to a new customer?",
      ]);
      expect(v1).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(v1).toEqual(v2);
    });

    it("splits policy documents into one passage per rule with exact physical line numbers", () => {
      const doc = [
        "# Returns Policy",
        "",
        "1. Unopened items can be returned within 14 days.",
        "2. Opened items can only be returned if damaged.",
      ].join("\n");

      const rules = splitPolicyDocument(doc);
      expect(rules).toEqual([
        { line: 3, content: "Unopened items can be returned within 14 days." },
        { line: 4, content: "Opened items can only be returned if damaged." },
      ]);

      expect(() => splitPolicyDocument("# Only a heading\n\n")).toThrow(
        PolicyDocumentError,
      );
      expect(() =>
        splitPolicyDocument("x".repeat(MAX_DOCUMENT_CHARS + 1)),
      ).toThrow(PolicyDocumentError);
    });
  });

  describe.skipIf(isPlaceholderPostgresUrl(testEnv.DATABASE_URL))(
    "2. pgvector RLS, cited search, abstention, admin document replacement, and cross-tenant isolation",
    () => {
      let companyA: ConnectedSession;
      let companyA2: ConnectedSession;
      let companyB: ConnectedSession;

      beforeAll(async () => {
        await ensureDatabaseExists(
          testEnv.DATABASE_URL!,
          DEDICATED_ENTERPRISE_DB_NAME,
        );
        await migrateAllTenantDatabases(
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

        companyA = await authorizeUser({
          name: "Search Admin A",
          email: "search-a@shared-a.pk",
          password: "Password12345!",
        });
        companyA2 = await authorizeUser({
          name: "Search Admin A2",
          email: "search-a2@shared-a2.pk",
          password: "Password12345!",
        });
        companyB = await authorizeUser({
          name: "Search Admin B",
          email: "search-b@enterprise-b.pk",
          password: "Password12345!",
        });

        await upsertTenantDirectoryEntry(testEnv.DB, {
          orgId: companyB.orgId,
          tier: "enterprise",
          databaseBinding: "HYPERDRIVE_ENTERPRISE",
        });

        await withPgClient(testEnv.DATABASE_URL, async (client) => {
          await seedCompanyFromDemo(client, companyA.orgId);
          await seedCompanyFromDemo(client, companyA2.orgId);
        });
        await withPgClient(testEnv.ENTERPRISE_DATABASE_URL, async (client) => {
          await seedCompanyFromDemo(client, companyB.orgId);
        });
      });

      it("enforces forced RLS on policy_documents and policy_passages across shared and enterprise DBs", async () => {
        for (const connUrl of [
          testEnv.APP_DATABASE_URL,
          testEnv.APP_ENTERPRISE_DATABASE_URL,
        ]) {
          await withPgClient(connUrl, async (client) => {
            const unoped = await client.query<{ cnt: number }>(
              "SELECT count(*)::int AS cnt FROM public.policy_passages",
            );
            expect(unoped.rows[0]?.cnt).toBe(0);

            const rlsRes = await client.query<{
              relname: string;
              relrowsecurity: boolean;
              relforcerowsecurity: boolean;
            }>(
              `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public'
                 AND c.relname IN ('policy_documents', 'policy_passages')`,
            );
            expect(rlsRes.rows).toHaveLength(2);
            for (const row of rlsRes.rows) {
              expect(row.relrowsecurity).toBe(true);
              expect(row.relforcerowsecurity).toBe(true);
            }
          });
        }
      });

      it("isolates policy search across companies, cites document & line, abstains off-topic, and enforces admin-only writes", async () => {
        // 1. Seed different discount rules in A (shared), A2 (shared neighbour), and B (enterprise).
        const addA = await callMcpTool(
          companyA.accessToken,
          "add_policy_document",
          {
            documentId: "discounts",
            title: "Discount Policy",
            content:
              "1. A new customer may receive a discount of up to 5% on their first order.\n2. Bulk orders over 50 units get 8%.",
          },
        );
        expect((addA.result as { isError?: boolean }).isError).toBeUndefined();

        await callMcpTool(companyA2.accessToken, "add_policy_document", {
          documentId: "discounts",
          title: "Discount Policy",
          content:
            "1. Secret neighbour rule: new customers receive 42% discount at A2.",
        });

        await callMcpTool(companyB.accessToken, "add_policy_document", {
          documentId: "discounts",
          title: "Discount Policy",
          content:
            "1. A new customer may receive a discount of up to 15% on their first order.",
        });

        // 2. Replace Company A's document in one transaction and verify old passages are replaced.
        const replaceA = await callMcpTool(
          companyA.accessToken,
          "add_policy_document",
          {
            documentId: "discounts",
            title: "Discount Policy",
            content:
              "1. A new customer may receive a discount of up to 5% on their first order.\n2. Returning customers get 10%.",
          },
        );
        const replaceOut = (
          replaceA.result as {
            structuredContent: { passagesStored: number; replacedPassages: number };
          }
        ).structuredContent;
        expect(replaceOut.passagesStored).toBe(2);
        expect(replaceOut.replacedPassages).toBe(2);

        // 3. Company A's search returns ONLY Company A's 5% rule with citation, never A2's 42% or B's 15%.
        const searchA = await callMcpTool(
          companyA.accessToken,
          "search_sales_policy",
          {
            question: "What discount can a new customer receive on their first order?",
          },
        );
        const outA = (
          searchA.result as {
            structuredContent: {
              abstained: boolean;
              passages: Array<{
                documentId: string;
                line: number;
                text: string;
              }>;
            };
          }
        ).structuredContent;
        expect(outA.abstained).toBe(false);
        expect(outA.passages[0]?.documentId).toBe("discounts");
        expect(outA.passages[0]?.line).toBe(1);
        expect(outA.passages[0]?.text).toContain("5%");
        expect(JSON.stringify(outA)).not.toContain("42%");
        expect(JSON.stringify(outA)).not.toContain("15%");

        // 4. Company B's search returns ONLY Company B's 15% rule.
        const searchB = await callMcpTool(
          companyB.accessToken,
          "search_sales_policy",
          {
            question: "What discount can a new customer receive on their first order?",
          },
        );
        const outB = (
          searchB.result as {
            structuredContent: {
              abstained: boolean;
              passages: Array<{ text: string }>;
            };
          }
        ).structuredContent;
        expect(outB.abstained).toBe(false);
        expect(outB.passages[0]?.text).toContain("15%");

        // 5. Off-topic question abstains cleanly with zero passages.
        const abstainRes = await callMcpTool(
          companyA.accessToken,
          "search_sales_policy",
          { question: "What is the office dress code for visitors?" },
        );
        const abstainOut = (
          abstainRes.result as {
            structuredContent: {
              abstained: boolean;
              passages: unknown[];
            };
          }
        ).structuredContent;
        expect(abstainOut.abstained).toBe(true);
        expect(abstainOut.passages).toHaveLength(0);

        // 6. Oversized document is refused with a clear recoverable error.
        const tooBigRes = await callMcpTool(
          companyA.accessToken,
          "add_policy_document",
          {
            documentId: "huge",
            title: "Huge",
            content: "1. " + "a".repeat(MAX_DOCUMENT_CHARS + 50),
          },
        );
        expect((tooBigRes.result as { isError?: boolean }).isError).toBe(true);

        // 7. Member role is refused (403 Forbidden) on add_policy_document.
        await testEnv.DB.prepare(
          `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
        )
          .bind(companyA.orgId, companyA.userId)
          .run();

        const memberAdd = await callMcpTool(
          companyA.accessToken,
          "add_policy_document",
          {
            documentId: "returns",
            title: "Returns",
            content: "1. Unopened items can be returned.",
          },
        );
        const memberOut = memberAdd.result as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        expect(memberOut.isError).toBe(true);
        expect(memberOut.content[0]!.text).toContain("403 Forbidden");
      });

      it("finds products by meaning per company via find_products and abstains when nothing matches", async () => {
        const embedder = createTestEmbedder();
        const entries = Object.entries(PRODUCT_DESCRIPTIONS);
        const vectors = await embedder.embed(entries.map(([, d]) => d));

        await forTenant(
          { connectionString: testEnv.DATABASE_URL!, orgId: companyA.orgId },
          async (client) => {
            for (let i = 0; i < entries.length; i += 1) {
              const [sku, desc] = entries[i]!;
              await setProductDescriptionEmbedding(
                client,
                companyA.orgId,
                sku,
                desc,
                vectors[i]!,
              );
            }
          },
        );

        const found = await callMcpTool(companyA.accessToken, "find_products", {
          request: "saffron threads to flavour and colour rice dishes",
        });
        const foundOut = (
          found.result as {
            structuredContent: {
              abstained: boolean;
              products: Array<{ sku: string }>;
            };
          }
        ).structuredContent;
        expect(foundOut.abstained).toBe(false);
        expect(foundOut.products[0]?.sku).toBe("SKU-SAFFRON-50G");

        // Company B has NO embedded products yet -> must abstain (zero leak from Company A).
        const foundB = await callMcpTool(
          companyB.accessToken,
          "find_products",
          {
            request: "saffron threads to flavour and colour rice dishes",
          },
        );
        const foundOutB = (
          foundB.result as {
            structuredContent: { abstained: boolean; products: unknown[] };
          }
        ).structuredContent;
        expect(foundOutB.abstained).toBe(true);
        expect(foundOutB.products).toHaveLength(0);
      });
    },
  );
});
