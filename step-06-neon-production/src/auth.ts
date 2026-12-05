import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import type { JWTPayload } from "jose";
import { fetchClientMetadataResource } from "./cimd-fetch";

export type CompanyRole = "admin" | "member";

export interface CallerContext {
  userId: string;
  userEmail: string;
  userName: string;
  /** Verified company (tenant) ID read strictly from the signed access token (`org_id`). */
  orgId: string;
  orgName: string;
  /** Current role looked up in D1 `member` on every request so demotions/removals take effect immediately. */
  role: CompanyRole;
}

export interface CompanyMemberRecord {
  userId: string;
  name: string;
  email: string;
  role: CompanyRole;
  joinedAt: string;
}

const PLACEHOLDER_SECRET = "replace-with-at-least-32-random-characters";

function randomCompactId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function normalizeRole(rawRole: string): CompanyRole {
  return rawRole === "admin" || rawRole === "owner" ? "admin" : "member";
}

function normalizeIsoTimestamp(value: unknown): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  if (typeof value === "number") {
    return new Date(value).toISOString();
  }
  if (value instanceof Date) {
    return new Date().toISOString();
  }
  return new Date().toISOString();
}

/**
 * Resolves the canonical public origin for this Worker.
 *
 * In production, `baseOrigin` is always pinned to `env.BETTER_AUTH_URL` so an
 * attacker's `Host` header can never poison OAuth discovery URLs or token
 * issuer/audience checks. On local loopback (`localhost` / `127.0.0.1`), we
 * match whichever loopback host the developer's browser or test runner used.
 */
export function resolveBaseOrigin(env: Env, requestUrl?: string): string {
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
 * Ensures the user belongs to at least one company in D1. On first sign-up,
 * creates a personal company and adds the user with the `admin` role.
 */
export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string },
): Promise<string> {
  const existing = await db
    .prepare(
      `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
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
  ]);

  return orgId;
}

/**
 * Creates a per-request Better Auth instance backed by Cloudflare D1 (`env.DB`).
 * D1 holds sign-in and organization membership records only; business sales
 * records live in Neon Postgres (`env.DATABASE_URL`).
 */
export function createAuth(env: Env, requestUrl?: string) {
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
              `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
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
                `SELECT "organizationId" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`,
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

/**
 * Resolves the signed-in caller's user, company, and *live* role for `/mcp`.
 */
export async function resolveCallerContext(
  db: D1Database,
  accessTokenClaims: JWTPayload,
): Promise<CallerContext | null> {
  const userId =
    typeof accessTokenClaims.sub === "string" ? accessTokenClaims.sub.trim() : "";
  const orgId =
    typeof accessTokenClaims.org_id === "string"
      ? accessTokenClaims.org_id.trim()
      : "";

  if (!userId || !orgId) {
    return null;
  }

  const row = await db
    .prepare(
      `SELECT
         m."role" AS role,
         o."name" AS orgName,
         u."name" AS userName,
         u."email" AS userEmail
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."userId" = ? AND m."organizationId" = ?
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{
      role: string;
      orgName: string;
      userName: string;
      userEmail: string;
    }>();

  if (!row) {
    return null;
  }

  return {
    userId,
    userEmail: row.userEmail,
    userName: row.userName,
    orgId,
    orgName: row.orgName,
    role: normalizeRole(row.role),
  };
}

/**
 * Lists all members belonging to `orgId` from D1.
 */
export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMemberRecord[]> {
  const result = await db
    .prepare(
      `SELECT
         m."userId" AS userId,
         u."name" AS name,
         u."email" AS email,
         m."role" AS role,
         m."createdAt" AS joinedAt
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?
       ORDER BY m."createdAt" ASC`,
    )
    .bind(orgId)
    .all<{
      userId: string;
      name: string;
      email: string;
      role: string;
      joinedAt: unknown;
    }>();

  return (result.results ?? []).map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    role: normalizeRole(row.role),
    joinedAt: normalizeIsoTimestamp(row.joinedAt),
  }));
}
