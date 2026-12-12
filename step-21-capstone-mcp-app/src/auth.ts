import { cimd } from "@better-auth/cimd";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

const PLACEHOLDER_SECRET = "replace-with-at-least-32-random-characters";

function randomCompactId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Resolves the canonical public origin for this Worker.
 */
export function resolveBaseOrigin(env: Cloudflare.Env, requestUrl?: string): string {
  const configured = env.BETTER_AUTH_URL?.trim().replace(/\/+$/, "");
  if (!configured) {
    throw new Error("BETTER_AUTH_URL is not configured.");
  }
  const configuredUrl = new URL(configured);

  if (requestUrl && isLoopbackHost(configuredUrl.hostname)) {
    const incomingUrl = new URL(requestUrl);
    if (
      incomingUrl.protocol === "http:" &&
      isLoopbackHost(incomingUrl.hostname)
    ) {
      return incomingUrl.origin;
    }
  }

  return configuredUrl.origin;
}

function assertValidAuthSecret(secret: string | undefined): string {
  const trimmed = secret?.trim() ?? "";
  if (!trimmed || trimmed === PLACEHOLDER_SECRET || trimmed.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET must be set to a strong random value of at least 32 characters.",
    );
  }
  return trimmed;
}

/**
 * Ensures the user belongs to at least one active company in D1. On first sign-up,
 * creates a personal company on the `shared` tier (`HYPERDRIVE`) as `admin`.
 */
export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string },
): Promise<string> {
  const existing = await db
    .prepare(
      `SELECT m."organizationId" AS organizationId
       FROM "member" m
       LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
       WHERE m."userId" = ?
         AND COALESCE(t."status", 'active') = 'active'
       ORDER BY m."createdAt" ASC
       LIMIT 1`,
    )
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing?.organizationId) {
    return existing.organizationId;
  }

  const orgId = randomCompactId("org");
  const memberId = randomCompactId("mem");
  const baseLabel =
    user.name?.trim() || user.email.split("@")[0]?.trim() || "Personal";
  const orgName = `${baseLabel}'s Company`;
  const slugBase =
    baseLabel
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "company";
  const slug = `${slugBase}-${orgId.slice(-6)}`;
  const now = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
      )
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`,
      )
      .bind(memberId, orgId, user.id, now),
    db
      .prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
         VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)`,
      )
      .bind(orgId, now, now),
  ]);

  return orgId;
}

/**
 * Creates a per-request Better Auth instance backed by Cloudflare D1 (`env.DB`),
 * including the organization, MCP OAuth and CIMD plugins.
 */
export function createAuth(env: Cloudflare.Env, requestUrl?: string) {
  const secret = assertValidAuthSecret(env.BETTER_AUTH_SECRET);
  const baseOrigin = resolveBaseOrigin(env, requestUrl);
  const mcpResource = `${baseOrigin}/mcp`;
  const baseHostname = new URL(baseOrigin).hostname;
  const trustedOrigins = isLoopbackHost(baseHostname)
    ? Array.from(
        new Set([
          baseOrigin,
          "http://localhost:8787",
          "http://127.0.0.1:8787",
          "http://localhost",
          "http://127.0.0.1",
        ]),
      )
    : [baseOrigin];

  return betterAuth({
    database: env.DB,
    secret,
    baseURL: baseOrigin,
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalOrganization(env.DB, user);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const membership = await env.DB.prepare(
              `SELECT m."organizationId" AS organizationId
               FROM "member" m
               LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
               WHERE m."userId" = ?
                 AND COALESCE(t."status", 'active') = 'active'
               ORDER BY m."createdAt" ASC
               LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();

            return {
              data: {
                ...session,
                activeOrganizationId: membership?.organizationId ?? null,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: true,
      }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: mcpResource,
        scopes: ["openid", "profile", "email", "offline_access", "mcp:access"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        selectAccount: {
          page: "/consent",
          shouldRedirect: async () => true,
        },
        postLogin: {
          page: "/consent",
          shouldRedirect: async () => false,
          consentReferenceId: async ({ user, session }) => {
            const activeOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId.trim()
                : "";

            if (activeOrgId) {
              const verifiedMembership = await env.DB.prepare(
                `SELECT m."organizationId" AS organizationId
                 FROM "member" m
                 LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
                 WHERE m."userId" = ?
                   AND m."organizationId" = ?
                   AND COALESCE(t."status", 'active') = 'active'
                 LIMIT 1`,
              )
                .bind(user.id, activeOrgId)
                .first<{ organizationId: string }>();

              if (verifiedMembership?.organizationId) {
                return verifiedMembership.organizationId;
              }
            }

            return ensurePersonalOrganization(env.DB, user);
          },
        },
        customAccessTokenClaims: async ({ referenceId }) => {
          return referenceId ? { org_id: referenceId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
