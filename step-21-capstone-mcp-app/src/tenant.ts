import type { JWTPayload } from "jose";

export type CompanyRole = "admin" | "member";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  requestId: string;
}

const forbiddenIdentityKeys = new Set([
  "orgid", "organizationid", "tenantid", "companyid", "userid",
]);

export function normalizeCompanyRole(role: string): CompanyRole {
  return role === "owner" || role === "admin" ? "admin" : "member";
}

function validSegment(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function tenantObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  { suffix }: { suffix: string },
): string {
  if (![tenant.orgId, tenant.userId, suffix].every(validSegment)) {
    throw new Error("Invalid tenant object name segment.");
  }
  return `org:${tenant.orgId}:user:${tenant.userId}:${suffix}`;
}

/** Resolve the connection's verified company and check live membership in one D1 query. */
export async function resolveTenantContext(
  db: D1Database,
  accessTokenClaims: JWTPayload,
  requestId: string,
): Promise<TenantContext | null> {
  const { sub: userId, org_id: orgId } = accessTokenClaims;
  if (!validSegment(orgId) || !validSegment(userId)) return null;

  const membership = await db.prepare(
    `SELECT m."role" AS role
     FROM "member" m
     INNER JOIN "organization" o ON o."id" = m."organizationId"
     INNER JOIN "user" u ON u."id" = m."userId"
     LEFT JOIN "tenants" t ON t."org_id" = o."id"
     WHERE m."userId" = ? AND m."organizationId" = ?
       AND COALESCE(t."status", 'active') = 'active'
     LIMIT 1`,
  ).bind(userId, orgId).first<{ role: string }>();

  return membership ? { orgId, userId, role: normalizeCompanyRole(membership.role), requestId } : null;
}

export function findForbiddenTenantInputKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenIdentityKeys.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())) return key;
    const nested = findForbiddenTenantInputKey(child);
    if (nested) return nested;
  }
  return null;
}
