import type { AuthInstance } from "./auth";
import { ForbiddenRoleError } from "./company-settings";
import { ToolValidationError } from "./production-tools";
import {
  normalizeCompanyRole,
  tenantKeyPrefix,
  type CompanyRole,
  type IsolationTier,
  type TenantContext,
} from "./tenant";

export interface UserCompanyMembership {
  organizationId: string;
  organizationName: string;
  slug: string;
  role: CompanyRole;
  tier: IsolationTier;
  isCurrentTokenCompany: boolean;
}

export interface ListMyCompaniesResult {
  currentOrganizationId: string;
  currentOrganizationName: string;
  currentTier: IsolationTier;
  companies: UserCompanyMembership[];
  switchingInstructions: string;
  summaryText: string;
}

export interface InvitedMemberResult {
  invitationId: string;
  organizationId: string;
  organizationName: string;
  email: string;
  role: CompanyRole;
  status: "pending";
  expiresAt: string;
  acceptUrl: string;
  summaryText: string;
}

export interface RemovedMemberResult {
  organizationId: string;
  organizationName: string;
  removedEmail: string;
  removedRole: CompanyRole;
  revokedImmediately: true;
  summaryText: string;
}

export interface AcceptInvitationOutcome {
  ok: boolean;
  status: number;
  message: string;
  organizationId?: string;
  organizationName?: string;
  role?: CompanyRole;
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Lists every active company the signed-in caller belongs to and explains that
 * switching companies requires reconnecting in the MCP client (no `switch_company` tool).
 */
export async function listUserCompanies(
  db: D1Database,
  ctx: TenantContext,
): Promise<ListMyCompaniesResult> {
  const res = await db
    .prepare(
      `SELECT
         o."id" AS orgId,
         o."name" AS orgName,
         o."slug" AS slug,
         m."role" AS role,
         COALESCE(t."tier", 'shared') AS tier
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."userId" = ?
         AND COALESCE(t."status", 'active') = 'active'
       ORDER BY m."createdAt" ASC`,
    )
    .bind(ctx.userId)
    .all<{
      orgId: string;
      orgName: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  const companies: UserCompanyMembership[] = (res.results ?? []).map((row) => ({
    organizationId: row.orgId,
    organizationName: row.orgName,
    slug: row.slug,
    role: normalizeCompanyRole(row.role),
    tier: row.tier === "enterprise" ? "enterprise" : "shared",
    isCurrentTokenCompany: row.orgId === ctx.orgId,
  }));

  const switchingInstructions =
    "This OAuth token is permanently bound to one company for its entire lifetime; no tool can switch the active company. " +
    "To work in another company listed above, reconnect the Stockroom MCP connector in Claude or ChatGPT and pick that company on the authorization screen.";

  const lines = companies.map(
    (c) =>
      `- ${c.organizationName} (${c.slug}) [id: ${c.organizationId}, role: ${c.role}, tier: ${c.tier}]${c.isCurrentTokenCompany ? " ← CURRENT TOKEN" : ""}`,
  );

  return {
    currentOrganizationId: ctx.orgId,
    currentOrganizationName: ctx.orgName,
    currentTier: ctx.tier,
    companies,
    switchingInstructions,
    summaryText:
      `You belong to ${companies.length} active Stockroom ${companies.length === 1 ? "company" : "companies"} ` +
      `(currently connected to "${ctx.orgName}", ${ctx.tier} tier):\n` +
      `${lines.join("\n")}\n\n` +
      switchingInstructions,
  };
}

/**
 * Admin-only tool helper that creates a Better Auth organization invitation
 * through Better Auth's database adapter (`(await auth.$context).adapter`) inside
 * `ctx.orgId`, returning the signed-in browser URL where the invitee can accept it.
 */
export async function inviteCompanyMember(
  auth: AuthInstance,
  db: D1Database,
  ctx: TenantContext,
  input: { email: string; role: CompanyRole },
  baseOrigin: string,
): Promise<InvitedMemberResult> {
  if (ctx.role !== "admin") {
    throw new ForbiddenRoleError(
      `403 Forbidden: invite_member requires the "admin" role in "${ctx.orgName}", ` +
        `but your current role is "${ctx.role}". Ask a company admin to send invitations.`,
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes("@")) {
    throw new ToolValidationError(
      `Invalid email address "${input.email}". Provide a valid work email address.`,
    );
  }

  // Check whether a user with this email is already an active member of `ctx.orgId`.
  const existingMember = await db
    .prepare(
      `SELECT m."id" AS memberId
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND lower(u."email") = ?
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ memberId: string }>();

  if (existingMember) {
    throw new ToolValidationError(
      `User "${normalizedEmail}" is already a member of "${ctx.orgName}". Use list_company_members to inspect current roles.`,
    );
  }

  const authContext = await auth.$context;
  const adapter = authContext.adapter;

  // Cancel any prior pending invitations for the same `(organizationId, email)`.
  const pendingInvites = await adapter.findMany<{
    id: string;
    email: string;
    status: string;
  }>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "status", value: "pending" },
    ],
  });

  for (const prev of pendingInvites) {
    if (prev.email.trim().toLowerCase() === normalizedEmail) {
      await adapter.update({
        model: "invitation",
        where: [{ field: "id", value: prev.id }],
        update: { status: "canceled" },
      });
    }
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);

  const created = await adapter.create<{
    id: string;
    organizationId: string;
    email: string;
    role: string;
    status: string;
    expiresAt: Date | string;
    createdAt: Date | string;
    inviterId: string;
  }>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: normalizedEmail,
      role: input.role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: ctx.userId,
    },
  });

  const acceptUrl = `${baseOrigin}/accept-invitation?id=${encodeURIComponent(created.id)}`;
  const expiresIso =
    created.expiresAt instanceof Date
      ? created.expiresAt.toISOString()
      : new Date(created.expiresAt).toISOString();

  return {
    invitationId: created.id,
    organizationId: ctx.orgId,
    organizationName: ctx.orgName,
    email: normalizedEmail,
    role: input.role,
    status: "pending",
    expiresAt: expiresIso,
    acceptUrl,
    summaryText:
      `Created pending ${input.role} invitation ${created.id} for ${normalizedEmail} to join "${ctx.orgName}" ` +
      `(expires ${expiresIso}). Share this signed-in acceptance link with ${normalizedEmail}: ${acceptUrl}`,
  };
}

/**
 * Accepts a pending company invitation from the signed-in `/accept-invitation` browser page.
 *
 * Security limit (documented in `TENANCY.md`):
 * Because this bootcamp server sends no outbound email, an invitation URL alone does not
 * prove ownership of the invited mailbox. Acceptance therefore succeeds **only** when:
 *   1. The caller has an active Better Auth session on this server,
 *   2. `sessionUser.email` matches `invitation.email` case-insensitively, AND
 *   3. `sessionUser.emailVerified === true` (blocking unverified pre-signup hijacking).
 */
export async function acceptCompanyInvitation(
  auth: AuthInstance,
  db: D1Database,
  sessionUser: {
    id: string;
    email: string;
    emailVerified?: boolean | number | null;
  } | null,
  invitationId: string,
): Promise<AcceptInvitationOutcome> {
  if (!sessionUser) {
    return {
      ok: false,
      status: 401,
      message: "Sign in first with the invited work email before accepting an invitation.",
    };
  }

  const trimmedId = invitationId.trim();
  if (!trimmedId) {
    return {
      ok: false,
      status: 400,
      message: "Missing invitation ID.",
    };
  }

  const inviteRow = await db
    .prepare(
      `SELECT
         i."id" AS id,
         i."organizationId" AS organizationId,
         i."email" AS email,
         i."role" AS role,
         i."status" AS status,
         i."expiresAt" AS expiresAt,
         o."name" AS organizationName,
         COALESCE(t."status", 'active') AS tenantStatus
       FROM "invitation" i
       INNER JOIN "organization" o ON o."id" = i."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE i."id" = ?
       LIMIT 1`,
    )
    .bind(trimmedId)
    .first<{
      id: string;
      organizationId: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: string | number;
      organizationName: string;
      tenantStatus: string;
    }>();

  if (!inviteRow || inviteRow.tenantStatus !== "active") {
    return {
      ok: false,
      status: 404,
      message: "Invitation was not found or the company is no longer active.",
    };
  }

  if (
    sessionUser.email.trim().toLowerCase() !==
    inviteRow.email.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 403,
      message:
        "403 Forbidden: this invitation belongs to a different email address than your signed-in account.",
    };
  }

  const isVerified =
    sessionUser.emailVerified === true || sessionUser.emailVerified === 1;
  if (!isVerified) {
    return {
      ok: false,
      status: 403,
      message:
        "403 Forbidden: because this server sends no email, invitations can only be accepted by accounts with a verified email address (see TENANCY.md).",
    };
  }

  if (inviteRow.status !== "pending") {
    return {
      ok: false,
      status: 409,
      message: `Invitation is no longer pending (current status: "${inviteRow.status}").`,
    };
  }

  const expiresMs =
    typeof inviteRow.expiresAt === "number"
      ? inviteRow.expiresAt
      : Date.parse(String(inviteRow.expiresAt));
  if (!Number.isNaN(expiresMs) && expiresMs <= Date.now()) {
    return {
      ok: false,
      status: 410,
      message: "Invitation has expired. Ask a company admin to send a fresh invitation.",
    };
  }

  const assignedRole = normalizeCompanyRole(inviteRow.role ?? "member");
  const authContext = await auth.$context;
  const adapter = authContext.adapter;

  const existingMembership = await db
    .prepare(
      `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1`,
    )
    .bind(inviteRow.organizationId, sessionUser.id)
    .first<{ id: string }>();

  if (!existingMembership) {
    await adapter.create({
      model: "member",
      data: {
        organizationId: inviteRow.organizationId,
        userId: sessionUser.id,
        role: assignedRole,
        createdAt: new Date(),
      },
    });
  }

  await adapter.update({
    model: "invitation",
    where: [{ field: "id", value: inviteRow.id }],
    update: { status: "accepted" },
  });

  return {
    ok: true,
    status: 200,
    organizationId: inviteRow.organizationId,
    organizationName: inviteRow.organizationName,
    role: assignedRole,
    message: `Accepted invitation! You are now a "${assignedRole}" in "${inviteRow.organizationName}". Reconnect in Claude or ChatGPT to select "${inviteRow.organizationName}".`,
  };
}

/**
 * Admin-only tool helper that removes a member (identified by work `email`, never a
 * `user_id` parameter) from `ctx.orgId` through Better Auth's database adapter.
 *
 * Because `/mcp` re-checks D1 membership on every request via `resolveTenantContext`,
 * any existing OAuth access token held by the removed user for `ctx.orgId` fails with
 * `403 Forbidden` on their very next call.
 */
export async function removeCompanyMember(
  auth: AuthInstance,
  db: D1Database,
  ctx: TenantContext,
  input: { email: string },
): Promise<RemovedMemberResult> {
  if (ctx.role !== "admin") {
    throw new ForbiddenRoleError(
      `403 Forbidden: remove_member requires the "admin" role in "${ctx.orgName}", ` +
        `but your current role is "${ctx.role}". Ask a company admin to manage members.`,
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT
         m."id" AS memberId,
         m."userId" AS targetUserId,
         m."role" AS role,
         u."email" AS email
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND lower(u."email") = ?
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{
      memberId: string;
      targetUserId: string;
      role: string;
      email: string;
    }>();

  if (!target) {
    throw new ToolValidationError(
      `Member "${normalizedEmail}" was not found in "${ctx.orgName}". Call list_company_members to view current members.`,
    );
  }

  const targetRole = normalizeCompanyRole(target.role);
  if (targetRole === "admin") {
    const adminCountRow = await db
      .prepare(
        `SELECT count(*) AS cnt
         FROM "member"
         WHERE "organizationId" = ? AND ("role" = 'admin' OR "role" = 'owner')`,
      )
      .bind(ctx.orgId)
      .first<{ cnt: number }>();

    if ((adminCountRow?.cnt ?? 0) <= 1) {
      throw new ToolValidationError(
        `Cannot remove "${normalizedEmail}" because they are the last admin of "${ctx.orgName}". Promote another admin first or close the company.`,
      );
    }
  }

  const authContext = await auth.$context;
  await authContext.adapter.delete({
    model: "member",
    where: [{ field: "id", value: target.memberId }],
  });

  // Clear `activeOrganizationId` on browser sessions pointing at `ctx.orgId` and
  // mark any stored opaque access/refresh tokens for `(targetUserId, ctx.orgId)` revoked.
  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = ? AND "activeOrganizationId" = ?`,
      )
      .bind(target.targetUserId, ctx.orgId),
    db
      .prepare(
        `UPDATE "oauthRefreshToken" SET "revoked" = ? WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL`,
      )
      .bind(nowIso, target.targetUserId, ctx.orgId),
    db
      .prepare(
        `UPDATE "oauthAccessToken" SET "revoked" = ? WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL`,
      )
      .bind(nowIso, target.targetUserId, ctx.orgId),
  ]);

  return {
    organizationId: ctx.orgId,
    organizationName: ctx.orgName,
    removedEmail: target.email,
    removedRole: targetRole,
    revokedImmediately: true,
    summaryText:
      `Removed ${target.email} (role: ${targetRole}) from "${ctx.orgName}". ` +
      `Live membership re-checks ensure any existing OAuth token for "${ctx.orgName}" held by ${target.email} is refused immediately on the next call.`,
  };
}

/**
 * Closes a company (Book Lesson 18.14): marks `tenants.status = 'closed'`, cancels
 * pending invitations, revokes company-bound tokens, and deletes all Workers KV keys
 * under `org:<orgId>:*` so no cached or note data lingers, and every existing OAuth
 * token for `orgId` fails `resolveTenantContext` on its very next request.
 */
export async function closeCompany(
  db: D1Database,
  kv: KVNamespace,
  orgId: string,
): Promise<{ closedOrgId: string; deletedKvKeys: number }> {
  const prefix = tenantKeyPrefix({ orgId });
  const now = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
         VALUES (?, 'shared', 'HYPERDRIVE', 'closed', ?, ?)
         ON CONFLICT ("org_id") DO UPDATE SET
           "status" = 'closed',
           "updated_at" = excluded."updated_at"`,
      )
      .bind(orgId, now, now),
    db
      .prepare(
        `UPDATE "invitation" SET "status" = 'canceled' WHERE "organizationId" = ? AND "status" = 'pending'`,
      )
      .bind(orgId),
    db
      .prepare(
        `UPDATE "session" SET "activeOrganizationId" = NULL WHERE "activeOrganizationId" = ?`,
      )
      .bind(orgId),
    db
      .prepare(
        `UPDATE "oauthRefreshToken" SET "revoked" = ? WHERE "referenceId" = ? AND "revoked" IS NULL`,
      )
      .bind(now, orgId),
    db
      .prepare(
        `UPDATE "oauthAccessToken" SET "revoked" = ? WHERE "referenceId" = ? AND "revoked" IS NULL`,
      )
      .bind(now, orgId),
  ]);

  let deletedKvKeys = 0;
  let cursor: string | undefined;
  do {
    const page = await kv.list({
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const key of page.keys) {
      await kv.delete(key.name);
      deletedKvKeys += 1;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return { closedOrgId: orgId, deletedKvKeys };
}
