import { applyD1Migrations, introspectWorkflow, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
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
  approveSalesReport,
  getSalesReportStatus,
  SALES_REPORT_APPROVAL_EVENT_TYPE,
  startSalesReport,
} from "../../src/sales-reports";
import type { TenantContext } from "../../src/tenant";

/**
 * Step 15 Workflow tests.
 *
 * These run inside the Workers runtime (`@cloudflare/vitest-plugin`), against a
 * real Neon branch from `.dev.vars`, because RLS and pgvector are part of what is
 * being tested. They prove three checklist items:
 *   1. the happy path publishes only after an admin approval,
 *   2. another company can neither read nor approve the run,
 *   3. a demoted approver is refused at publish time (authority at run time).
 */

interface TestEnv extends Env {
  TEST_CONNECTOR_PASSWORD: string;
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
}

const testEnv = env as unknown as TestEnv;
const hasRealNeon =
  Boolean(testEnv.DATABASE_URL) &&
  !isPlaceholderPostgresUrl(testEnv.DATABASE_URL);

const enterpriseOwnerUrl = hasRealNeon
  ? testEnv.ENTERPRISE_DATABASE_URL &&
    !isPlaceholderPostgresUrl(testEnv.ENTERPRISE_DATABASE_URL)
    ? testEnv.ENTERPRISE_DATABASE_URL
    : deriveDedicatedDatabaseUrl(
        testEnv.DATABASE_URL!,
        DEDICATED_ENTERPRISE_DB_NAME,
      )
  : "";

interface SeededTenant {
  ctx: TenantContext;
  orgId: string;
  userId: string;
}

async function seedD1Member(options: {
  orgId: string;
  userId: string;
  role: "admin" | "member";
  email: string;
  name: string;
  orgSlug: string;
}): Promise<TenantContext> {
  const now = new Date().toISOString();
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(options.userId, options.name, options.email, now, now),
    testEnv.DB.prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
       VALUES (?, ?, ?, ?)`,
    ).bind(options.orgId, `Org ${options.orgId}`, options.orgSlug, now),
    testEnv.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(
      `mem_${options.userId}`,
      options.orgId,
      options.userId,
      options.role,
      now,
    ),
    testEnv.DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
       VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)`,
    ).bind(options.orgId, now, now),
  ]);

  return {
    orgId: options.orgId,
    orgName: `Org ${options.orgId}`,
    orgSlug: options.orgSlug,
    userId: options.userId,
    userEmail: options.email,
    userName: options.name,
    role: options.role,
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    requestId: crypto.randomUUID(),
  };
}

async function seedTenant(
  label: string,
  role: "admin" | "member",
): Promise<SeededTenant> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const orgId = `org_wf_${label}_${suffix}`;
  const userId = `usr_wf_${label}_${suffix}`;
  const ctx = await seedD1Member({
    orgId,
    userId,
    role,
    email: `${label}-${suffix}@step13.test`,
    name: `${label} user`,
    orgSlug: `wf-${label}-${suffix}`,
  });

  await withPgClient(testEnv.DATABASE_URL!, async (client) => {
    await seedCompanyFromDemo(client, orgId);
  });

  return { ctx, orgId, userId };
}

async function addAdminToTenant(tenant: SeededTenant): Promise<TenantContext> {
  const userId = `usr_wf_admin_${crypto.randomUUID().slice(0, 8)}`;
  const email = `${userId}@step13.test`;
  const name = "Second admin";
  const now = new Date().toISOString();

  // Only add the user and the membership: the company already exists, so
  // inserting another `organization` row with the same id would fail.
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(userId, name, email, now, now),
    testEnv.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'admin', ?)`,
    ).bind(`mem_${userId}`, tenant.orgId, userId, now),
  ]);

  return {
    ...tenant.ctx,
    userId,
    userEmail: email,
    userName: name,
    role: "admin",
    requestId: crypto.randomUUID(),
  };
}

async function countReportRows(orgId: string, reportId: string): Promise<number> {
  return withPgClient(testEnv.DATABASE_URL!, async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const res = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.sales_reports
       WHERE org_id = $1 AND report_id = $2`,
      [orgId, reportId],
    );
    await client.query("COMMIT");
    return Number(res.rows[0]?.cnt ?? "0");
  });
}

/**
 * Sends the approval through the real Workflow binding, exactly as
 * `approve_report` does. Workflows buffers an event that arrives just before
 * `waitForEvent` registers its waiter, so this cannot race the wait step.
 */
async function sendApprovalEvent(
  reportId: string,
  payload: { approved: boolean; approvedByUserId: string; note?: string },
): Promise<void> {
  const handle = await testEnv.SALES_REPORT_WORKFLOW.get(reportId);
  await handle.sendEvent({
    type: SALES_REPORT_APPROVAL_EVENT_TYPE,
    payload,
  });
}

describe.runIf(hasRealNeon)(
  "Step 15 — Durable year-end sales reports with Cloudflare Workflows",
  () => {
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
            ownerConnectionString: enterpriseOwnerUrl,
          },
        ],
        testEnv.TEST_NEON_MIGRATIONS,
        testEnv.TEST_CONNECTOR_PASSWORD,
      );
    });

    it("publishes only after an admin approval, and refuses another company", async () => {
      const owner = await seedTenant("happy", "admin");
      const outsider = await seedTenant("other", "admin");

      const introspector = await introspectWorkflow(
        testEnv.SALES_REPORT_WORKFLOW,
      );
      try {
        await introspector.modifyAll(async (m) => {
          await m.disableSleeps();
          await m.mockEvent({
            type: SALES_REPORT_APPROVAL_EVENT_TYPE,
            payload: {
              approved: true,
              approvedByUserId: owner.userId,
            },
          });
        });

        const started = await startSalesReport(testEnv, owner.ctx, 2026);
        expect(started.status).toBe("running");

        const instances = await introspector.get();
        expect(instances.length).toBe(1);
        const instance = instances[0]!;
        await instance.waitForStatus("complete");

        const output = (await instance.getOutput()) as { status: string };
        expect(output.status).toBe("published");

        const status = await getSalesReportStatus(
          testEnv,
          owner.ctx,
          started.reportId,
        );
        expect(status).not.toBeNull();
        expect(status!.status).toBe("published");
        expect(status!.finished).toBe(true);
        expect(status!.totals).not.toBeNull();
        expect(status!.totals!.year).toBe(2026);
        expect(status!.totals!.orderCount).toBeGreaterThan(0);
        expect(status!.totals!.months.length).toBeGreaterThan(0);
        expect(status!.totals!.topProducts.length).toBeGreaterThan(0);
        expect(status!.publishedAt).not.toBeNull();
        expect(status!.approvedByUserId).toBe(owner.userId);

        // Cross-tenant isolation: another company cannot read the run.
        expect(
          await getSalesReportStatus(testEnv, outsider.ctx, started.reportId),
        ).toBeNull();

        // ... nor approve it.
        await expect(
          approveSalesReport(testEnv, outsider.ctx, {
            reportId: started.reportId,
            approve: true,
          }),
        ).rejects.toThrow(/not found/i);

        // The report is still published and unchanged for its own company.
        const reread = await getSalesReportStatus(
          testEnv,
          owner.ctx,
          started.reportId,
        );
        expect(reread!.status).toBe("published");
      } finally {
        await introspector.dispose();
      }
    });

    it("lets only an admin approve, and publishes the report with the admin's identity", async () => {
      const starter = await seedTenant("memberstarter", "member");
      const admin = await addAdminToTenant(starter);

      const introspector = await introspectWorkflow(
        testEnv.SALES_REPORT_WORKFLOW,
      );
      try {
        const started = await startSalesReport(testEnv, starter.ctx, 2026);
        const instances = await introspector.get();
        const instance = instances[0]!;
        await instance.waitForStepResult({ name: "save-report-totals" });

        await expect(
          approveSalesReport(testEnv, starter.ctx, {
            reportId: started.reportId,
            approve: true,
          }),
        ).rejects.toThrow(/requires the 'admin' role/i);

        const beforeApproval = await getSalesReportStatus(
          testEnv,
          starter.ctx,
          started.reportId,
        );
        expect(beforeApproval!.status).toBe("awaiting_approval");

        // Deliver the approval through the real binding. Workflows buffers an
        // event that arrives just before `waitForEvent` registers its waiter,
        // so this cannot race the wait step.
        await sendApprovalEvent(started.reportId, {
          approved: true,
          approvedByUserId: admin.userId,
        });

        await instance.waitForStatus("complete");
        const status = await getSalesReportStatus(
          testEnv,
          starter.ctx,
          started.reportId,
        );
        expect(status!.status).toBe("published");
        expect(status!.approvedByUserId).toBe(admin.userId);
      } finally {
        await introspector.dispose();
      }
    });

    it("refuses to publish when the approver is demoted mid-run (authority at run time)", async () => {
      const owner = await seedTenant("demote", "admin");

      const introspector = await introspectWorkflow(
        testEnv.SALES_REPORT_WORKFLOW,
      );
      try {
        const started = await startSalesReport(testEnv, owner.ctx, 2026);
        const instances = await introspector.get();
        const instance = instances[0]!;

        await instance.waitForStepResult({ name: "save-report-totals" });

        // Demote the approver after the report was built but before approval.
        await testEnv.DB.prepare(
          `UPDATE "member" SET "role" = 'member'
           WHERE "userId" = ? AND "organizationId" = ?`,
        )
          .bind(owner.userId, owner.orgId)
          .run();

        await sendApprovalEvent(started.reportId, {
          approved: true,
          approvedByUserId: owner.userId,
        });

        await instance.waitForStatus("complete");
        const output = (await instance.getOutput()) as {
          status: string;
          reason?: string;
        };
        expect(output.status).toBe("refused");
        expect(output.reason).toMatch(/no longer an admin/i);

        const status = await getSalesReportStatus(
          testEnv,
          owner.ctx,
          started.reportId,
        );
        expect(status!.status).toBe("refused");
        expect(status!.publishedAt).toBeNull();
        expect(status!.refusalReason).toMatch(/no longer an admin/i);
      } finally {
        await introspector.dispose();
      }
    });

    it("retries a failed save step and still writes exactly one report row", async () => {
      const owner = await seedTenant("retry", "admin");

      const introspector = await introspectWorkflow(
        testEnv.SALES_REPORT_WORKFLOW,
      );
      try {
        await introspector.modifyAll(async (m) => {
          await m.disableSleeps();
          await m.disableRetryDelays();
          await m.mockStepError(
            { name: "save-report-totals" },
            new Error("simulated transient Neon timeout"),
            1,
          );
          await m.mockEvent({
            type: SALES_REPORT_APPROVAL_EVENT_TYPE,
            payload: {
              approved: true,
              approvedByUserId: owner.userId,
            },
          });
        });

        const started = await startSalesReport(testEnv, owner.ctx, 2026);
        const instances = await introspector.get();
        const instance = instances[0]!;
        await instance.waitForStatus("complete");

        const output = (await instance.getOutput()) as { status: string };
        expect(output.status).toBe("published");
        expect(
          await countReportRows(owner.orgId, started.reportId),
        ).toBe(1);
      } finally {
        await introspector.dispose();
      }
    });
  },
);
