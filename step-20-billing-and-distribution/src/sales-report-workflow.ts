import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import {
  createSalesReportRow,
  expireSalesReport,
  failSalesReport,
  MAX_SALES_REPORT_ORDERS,
  MAX_SALES_REPORT_PAGES,
  mergeSalesReportPages,
  publishSalesReport,
  readSalesReportPage,
  refuseSalesReport,
  SALES_REPORT_APPROVAL_EVENT_TYPE,
  SALES_REPORT_APPROVAL_TIMEOUT,
  SALES_REPORT_PAGE_SIZE,
  saveSalesReportTotals,
  updateSalesReportProgress,
  verifyApproverStillAdmin,
  type SalesReportApprovalPayload,
  type SalesReportPageResult,
  type SalesReportWorkflowParams,
} from "./sales-reports";
import { verifyTenantEnvelope, type TenantContext } from "./tenant";
import { assertPaidPlanAtRuntime } from "./billing";

/**
 * Step 15: `generate_sales_report`.
 *
 * A durable, multi-step job that:
 *   1. creates its report row (idempotent),
 *   2. reads the year's paid/shipped orders in bounded keyset pages,
 *   3. merges the page totals in plain code,
 *   4. saves the finished report to Neon,
 *   5. waits up to two days for a manager's approval event,
 *   6. re-checks live authority right before publishing.
 *
 * Each step's result is saved by Workflows, so a crash, redeploy or a new Worker
 * version resumes from the last finished step instead of starting over.
 */

const STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/** Small, bounded database-only step for status writes after a refusal. */
const SHORT_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds" },
  timeout: "1 minute",
};

export interface SalesReportRunOutput {
  reportId: string;
  year: number;
  status: "published" | "refused" | "expired" | "failed";
  reason?: string;
}

type AuthorityOutcome =
  | { ok: true; starter: TenantContext }
  | { ok: false; reason: string };

type PublishOutcome =
  | { ok: true; approvedByUserId: string }
  | { ok: false; reason: string };

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ): Promise<SalesReportRunOutput> {
    const params = event.payload;

    try {
      return await this.generateReport(params, step);
    } catch (err) {
      // Best effort: leave a readable reason in Neon before the instance errors.
      await failSalesReport(
        this.env,
        params.envelope.orgId,
        params.reportId,
        `Workflow failed: ${err instanceof Error ? err.message : String(err)}`,
      ).catch(() => {});
      throw err;
    }
  }

  private async generateReport(
    params: SalesReportWorkflowParams,
    step: WorkflowStep,
  ): Promise<SalesReportRunOutput> {
    // ---- 1. Create the report row -----------------------------------------
    const created = await step.do(
      "create-report-row",
      STEP_CONFIG,
      async (): Promise<{ ok: true } | { ok: false; status: "refused"; reason: string }> => {
        const authority = await this.requireStarter(params);
        if (!authority.ok) {
          return { ok: false, status: "refused", reason: authority.reason };
        }

        await createSalesReportRow(this.env, authority.starter, {
          reportId: params.reportId,
          year: params.year,
          currency: params.currency,
        });
        return { ok: true };
      },
    );

    if (!created.ok) {
      return this.outcome(params, "refused", created.reason);
    }

    // ---- 2. Read orders in bounded pages ----------------------------------
    const pages: SalesReportPageResult[] = [];
    let afterOrderId: string | null = null;
    let ordersScanned = 0;

    for (let pageNumber = 1; pageNumber <= MAX_SALES_REPORT_PAGES; pageNumber += 1) {
      const after = afterOrderId;

      const pageResult = await step.do(
        `read-sales-page-${pageNumber}`,
        STEP_CONFIG,
        async (): Promise<
          | { refused: true; reason: string }
          | { refused: false; page: SalesReportPageResult }
        > => {
          // Authority at run time: a member removed mid-report stops here,
          // even though the token that started the run may still be valid.
          const authority = await this.requireStarter(params);
          if (!authority.ok) {
            return { refused: true, reason: authority.reason };
          }

          const page = await readSalesReportPage(this.env, authority.starter, {
            pageNumber,
            year: params.year,
            afterOrderId: after,
            pageSize: SALES_REPORT_PAGE_SIZE,
          });

          await updateSalesReportProgress(
            this.env,
            authority.starter,
            params.reportId,
            {
              currentStep: `read-sales-page-${pageNumber}`,
              pagesProcessed: pageNumber,
              ordersScanned: ordersScanned + page.ordersInPage,
            },
          );

          return { refused: false, page };
        },
      );

      if (pageResult.refused) {
        return this.outcome(params, "refused", pageResult.reason);
      }

      ordersScanned += pageResult.page.ordersInPage;
      pages.push(pageResult.page);

      if (!pageResult.page.hasMore) {
        break;
      }

      if (pageNumber === MAX_SALES_REPORT_PAGES) {
        const reason =
          `This year has more than ${MAX_SALES_REPORT_ORDERS} paid/shipped orders, which is the per-report limit. ` +
          "Split the report by quarter or report the year again after archiving older orders.";
        await step.do("mark-report-too-large", SHORT_STEP_CONFIG, async () => {
          await failSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: true };
        });
        return this.outcome(params, "failed", reason);
      }

      afterOrderId = pageResult.page.lastOrderId;
    }

    // ---- 3. Merge page totals (pure compute, safe to replay) --------------
    const totals = await step.do("merge-page-totals", async () =>
      mergeSalesReportPages(params.year, params.currency, pages),
    );

    // ---- 4. Save the report and move to awaiting approval -----------------
    const saved = await step.do(
      "save-report-totals",
      STEP_CONFIG,
      async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
        const authority = await this.requireStarter(params);
        if (!authority.ok) {
          return { ok: false, reason: authority.reason };
        }

        await saveSalesReportTotals(
          this.env,
          authority.starter,
          params.reportId,
          totals,
        );
        return { ok: true };
      },
    );

    if (!saved.ok) {
      return this.outcome(params, "refused", saved.reason);
    }

    // ---- 5. Wait for the manager's approval event -------------------------
    let approval: SalesReportApprovalPayload;
    try {
      const event = await step.waitForEvent<SalesReportApprovalPayload>(
        "wait-for-manager-approval",
        {
          type: SALES_REPORT_APPROVAL_EVENT_TYPE,
          timeout: SALES_REPORT_APPROVAL_TIMEOUT,
        },
      );
      approval = event.payload;
    } catch (err) {
      const isTimeout =
        err instanceof Error && /timeout|timed out|not received/i.test(err.message);
      if (!isTimeout) {
        throw err;
      }

      const reason =
        `Approval did not arrive within ${SALES_REPORT_APPROVAL_TIMEOUT}, so the report was not published.`;
      await step.do("mark-report-expired", SHORT_STEP_CONFIG, async () => {
        await expireSalesReport(
          this.env,
          params.envelope.orgId,
          params.reportId,
          reason,
        );
        return { ok: true };
      });
      return this.outcome(params, "expired", reason);
    }

    // ---- 6. Re-check authority before publishing --------------------------
    const approvedByUserId =
      typeof approval.approvedByUserId === "string"
        ? approval.approvedByUserId.trim()
        : "";

    const authority = await step.do(
      "verify-approval-authority",
      STEP_CONFIG,
      async (): Promise<PublishOutcome> => {
        if (!approvedByUserId) {
          const reason =
            "Approval event refused: the event did not identify an approver.";
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: false, reason };
        }

        const approver = await verifyApproverStillAdmin(
          this.env,
          params.envelope,
          approvedByUserId,
        );
        if (!approver) {
          const reason =
            "Publish refused at run time: the approver is no longer an admin of this company.";
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: false, reason };
        }

        if (!approval.approved) {
          const reason = approval.note
            ? `Manager rejected the report: ${approval.note}`
            : "Manager rejected the report.";
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: false, reason };
        }

        const starter = await this.requireStarter(params);
        if (!starter.ok) {
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            starter.reason,
          );
          return { ok: false, reason: starter.reason };
        }

        return { ok: true, approvedByUserId: approver.userId };
      },
    );

    if (!authority.ok) {
      return this.outcome(params, "refused", authority.reason);
    }

    // ---- 7. Publish --------------------------------------------------------
    const published = await step.do(
      "publish-report",
      STEP_CONFIG,
      async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
        const starter = await this.requireStarter(params);
        if (!starter.ok) {
          return { ok: false, reason: starter.reason };
        }

        // Authority at run time, immediately before the consequential write.
        const approver = await verifyApproverStillAdmin(
          this.env,
          params.envelope,
          authority.approvedByUserId,
        );
        if (!approver) {
          const reason =
            "Publish refused at run time: the approver lost the admin role before the report was published.";
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: false, reason };
        }

        const didPublish = await publishSalesReport(
          this.env,
          starter.starter,
          params.reportId,
          approver.userId,
        );
        if (!didPublish) {
          const reason =
            "The report was no longer awaiting approval when the publish step ran, so it was not published.";
          await refuseSalesReport(
            this.env,
            params.envelope.orgId,
            params.reportId,
            reason,
          );
          return { ok: false, reason };
        }

        return { ok: true };
      },
    );

    if (!published.ok) {
      return this.outcome(params, "refused", published.reason);
    }

    return this.outcome(params, "published");
  }

  private outcome(
    params: SalesReportWorkflowParams,
    status: SalesReportRunOutput["status"],
    reason?: string,
  ): SalesReportRunOutput {
    return {
      reportId: params.reportId,
      year: params.year,
      status,
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * Re-verifies the run's starter against D1. Used at the start of every data
   * step so a removed member or a closed company stops the job immediately.
   */
  private async requireStarter(
    params: SalesReportWorkflowParams,
  ): Promise<AuthorityOutcome> {
    let live: TenantContext | null = null;
    try {
      live = await verifyTenantEnvelope(this.env.DB, params.envelope);
    } catch {
      live = null;
    }

    if (!live) {
      const reason =
        "Report refused at run time: the starter is no longer an active member of this company (or the company has been closed).";
      await refuseSalesReport(
        this.env,
        params.envelope.orgId,
        params.reportId,
        reason,
      );
      return { ok: false, reason };
    }
    try {
      await assertPaidPlanAtRuntime(this.env, live);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Report refused: the company's paid plan is no longer active.";
      await refuseSalesReport(
        this.env,
        params.envelope.orgId,
        params.reportId,
        reason,
      );
      return { ok: false, reason };
    }

    return { ok: true, starter: live };
  }
}
