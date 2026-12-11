import type { JWTPayload } from "jose";

export type CompanyRole = "admin" | "member";
export type IsolationTier = "shared" | "enterprise";
export type DatabaseBindingName = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

/**
 * Per-request verified tenant and caller authority resolved **once** at the `/mcp`
 * boundary and passed explicitly to every tool, resource, and prompt handler.
 *
 * Security invariants (Book Lessons 18.10, 18.12, 18.14):
 * - `orgId` and `userId` come exclusively from the verified OAuth 2.1 JWT — never
 *   from tool inputs, headers, cookies, or query parameters.
 * - Membership, `role`, `tier`, and `status` are re-read from D1 on **every**
 *   request so member removals, admin demotions, and company closures take effect
 *   on the very next call without waiting for JWT expiry.
 */
export interface TenantContext {
  orgId: string;
  orgName: string;
  orgSlug: string;
  userId: string;
  userEmail: string;
  userName: string;
  role: CompanyRole;
  tier: IsolationTier;
  databaseBinding: DatabaseBindingName;
  requestId: string;
}

/**
 * Tenant envelope carried with every background Queue message, Workflow run,
 * MCP Task, and Event in Steps 12–16, and re-verified before touching data.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/**
 * Input parameter names that no tool, resource, or prompt may ever accept.
 * Identity and company scope come solely from the verified OAuth token.
 */
export const FORBIDDEN_TENANT_INPUT_KEYS = [
  "org_id",
  "orgid",
  "organization_id",
  "organizationid",
  "tenant_id",
  "tenantid",
  "company_id",
  "companyid",
  "user_id",
  "userid",
] as const;

const FORBIDDEN_KEY_SET = new Set<string>(FORBIDDEN_TENANT_INPUT_KEYS);

export function normalizeCompanyRole(rawRole: string): CompanyRole {
  return rawRole === "admin" || rawRole === "owner" ? "admin" : "member";
}

function normalizeIsolationTier(rawTier: string | null | undefined): IsolationTier {
  return rawTier === "enterprise" ? "enterprise" : "shared";
}

function normalizeDatabaseBinding(
  tier: IsolationTier,
  rawBinding: string | null | undefined,
): DatabaseBindingName {
  if (rawBinding === "HYPERDRIVE_ENTERPRISE") {
    return "HYPERDRIVE_ENTERPRISE";
  }
  if (rawBinding === "HYPERDRIVE") {
    return "HYPERDRIVE";
  }
  return tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

/**
 * Validates one identifier segment used inside KV keys, Durable Object names,
 * or `TenantEnvelope` payloads so a malformed or adversarial value can never
 * break out of `org:<orgId>:...` via colons, whitespace, or path traversal.
 */
export function assertSafeTenantSegment(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label}: value must be a non-empty string.`);
  }
  if (value !== value.trim()) {
    throw new Error(
      `Invalid ${label}: leading or trailing whitespace is not allowed.`,
    );
  }
  if (
    value.includes(":") ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    /[\s\x00-\x1f\x7f]/.test(value)
  ) {
    throw new Error(
      `Invalid ${label}: colons, path separators, whitespace, and control characters are forbidden.`,
    );
  }
  return value;
}

/**
 * Builds a deterministic, tenant-scoped Workers KV key:
 *   `org:<orgId>:<part1>:<part2>:...`
 *
 * Examples:
 * - `tenantKey(ctx, "settings")` -> `"org:org_123:settings"`
 * - `tenantKey(ctx, "user", ctx.userId, "note", noteId)` -> `"org:org_123:user:usr_456:note:note_a1b2c3d4"`
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error(
      "tenantKey requires at least one key segment after the tenant context.",
    );
  }
  const safeParts = parts.map((part, idx) =>
    assertSafeTenantSegment(part, `key part[${idx}]`),
  );
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a trailing-colon KV prefix for safe `kv.list({ prefix })` scans:
 * - `tenantKeyPrefix(ctx)` -> `"org:<orgId>:"`
 * - `tenantKeyPrefix(ctx, "user", ctx.userId, "note")` -> `"org:<orgId>:user:<userId>:note:"`
 */
export function tenantKeyPrefix(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    return `org:${orgId}:`;
  }
  return `${tenantKey({ orgId }, ...parts)}:`;
}

export interface TenantObjectNameOptions {
  /**
   * `"user"` (default) scopes the Durable Object to one user inside one company
   * (`org:<orgId>:user:<userId>`). `"company"` scopes it to the company as a whole
   * (`org:<orgId>`), e.g. for per-company quotas or live broadcasts.
   */
  scope?: "user" | "company";
  /** Optional sub-namespace appended after the base name, e.g. `"drafts"`. */
  suffix?: string;
}

/**
 * Builds a deterministic Durable Object name strictly from verified `TenantContext`
 * identifiers (never from tool input), reused from Step 11 onward:
 * - `tenantObjectName(ctx)` -> `"org:<orgId>:user:<userId>"`
 * - `tenantObjectName(ctx, { scope: "company" })` -> `"org:<orgId>"`
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  options: TenantObjectNameOptions = {},
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  const scope = options.scope ?? "user";
  const suffix =
    options.suffix !== undefined
      ? `:${assertSafeTenantSegment(options.suffix, "object suffix")}`
      : "";

  if (scope === "company") {
    return `org:${orgId}${suffix}`;
  }

  const userId = assertSafeTenantSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}${suffix}`;
}

/**
 * Creates a validated `TenantEnvelope` (`{ orgId, userId, requestId }`) to attach
 * to Queue messages, Workflow parameters, MCP Tasks, and Events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): TenantEnvelope {
  return {
    orgId: assertSafeTenantSegment(ctx.orgId, "envelope.orgId"),
    userId: assertSafeTenantSegment(ctx.userId, "envelope.userId"),
    requestId: assertSafeTenantSegment(ctx.requestId, "envelope.requestId"),
  };
}

/**
 * Resolves `{ orgId, userId, role, tier }` from verified JWT claims (`sub` + `org_id`)
 * and re-verifies live membership, role, and active tenant status in D1.
 */
export async function resolveTenantContext(
  db: D1Database,
  accessTokenClaims: JWTPayload,
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const userId =
    typeof accessTokenClaims.sub === "string"
      ? accessTokenClaims.sub.trim()
      : "";
  const orgId =
    typeof accessTokenClaims.org_id === "string"
      ? accessTokenClaims.org_id.trim()
      : "";

  if (!userId || !orgId) {
    return null;
  }

  return lookupLiveTenantAuthority(db, orgId, userId, requestId);
}

/**
 * Re-verifies a `TenantEnvelope` at execution time before a background Queue consumer,
 * Workflow step, Task, or Event performs any consequential action (Book Lesson 18.14).
 * Returns `null` if the user was removed or the company was closed since enqueue time.
 */
export async function verifyTenantEnvelope(
  db: D1Database,
  envelope: TenantEnvelope,
): Promise<TenantContext | null> {
  const orgId = assertSafeTenantSegment(envelope.orgId, "envelope.orgId");
  const userId = assertSafeTenantSegment(envelope.userId, "envelope.userId");
  const requestId = assertSafeTenantSegment(
    envelope.requestId,
    "envelope.requestId",
  );
  return lookupLiveTenantAuthority(db, orgId, userId, requestId);
}

async function lookupLiveTenantAuthority(
  db: D1Database,
  orgId: string,
  userId: string,
  requestId: string,
): Promise<TenantContext | null> {
  const row = await db
    .prepare(
      `SELECT
         m."role" AS role,
         o."name" AS orgName,
         o."slug" AS orgSlug,
         u."name" AS userName,
         u."email" AS userEmail,
         COALESCE(t."tier", 'shared') AS tier,
         COALESCE(t."database_binding", 'HYPERDRIVE') AS databaseBinding,
         COALESCE(t."status", 'active') AS tenantStatus
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."userId" = ? AND m."organizationId" = ?
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{
      role: string;
      orgName: string;
      orgSlug: string;
      userName: string;
      userEmail: string;
      tier: string;
      databaseBinding: string;
      tenantStatus: string;
    }>();

  if (!row || row.tenantStatus !== "active") {
    return null;
  }

  const tier = normalizeIsolationTier(row.tier);
  return {
    orgId,
    orgName: row.orgName,
    orgSlug: row.orgSlug,
    userId,
    userEmail: row.userEmail,
    userName: row.userName,
    role: normalizeCompanyRole(row.role),
    tier,
    databaseBinding: normalizeDatabaseBinding(tier, row.databaseBinding),
    requestId,
  };
}

/**
 * Recursively scans incoming MCP `tools/call` or `prompts/get` argument objects
 * for forbidden tenant/user identifier keys (`org_id`, `orgId`, `user_id`, `userId`, etc.).
 */
export function findForbiddenTenantInputKey(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findForbiddenTenantInputKey(item);
      if (nested) {
        return nested;
      }
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.replace(/[^a-zA-Z0-9_]/g, "").toLowerCase();
    if (FORBIDDEN_KEY_SET.has(normalized) || FORBIDDEN_KEY_SET.has(key.toLowerCase())) {
      return key;
    }
    const nested = findForbiddenTenantInputKey(child);
    if (nested) {
      return nested;
    }
  }
  return null;
}
