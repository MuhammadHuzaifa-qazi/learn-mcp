import { describe, expect, it } from "vitest";
import { taskState, taskStatusForReport } from "../../src/tasks";
import type { SalesReportStatusResult } from "../../src/sales-reports";

function report(status: SalesReportStatusResult["status"]): SalesReportStatusResult {
  return {
    reportId: "report-task-test",
    year: 2026,
    status,
    workflowStatus: "running",
    workflowError: null,
    currentStep: status,
    pagesProcessed: 2,
    ordersScanned: 20,
    currency: "PKR",
    requestedByUserId: "user-task-test",
    approvedByUserId: null,
    approvalDecision: null,
    approvalNote: null,
    refusalReason: status === "refused" ? "Authority was removed." : null,
    errorMessage: status === "cancelled" ? "The MCP task was cancelled." : null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:01:00.000Z",
    publishedAt: null,
    finished: status === "published" || status === "cancelled" || status === "failed" || status === "refused" || status === "expired",
    totals: null,
    summaryText: `Report status: ${status}`,
  };
}

describe("MCP Tasks state mapping", () => {
  it("maps Workflow/report states to the Tasks lifecycle", () => {
    expect(taskStatusForReport(report("running"))).toBe("working");
    expect(taskStatusForReport(report("awaiting_approval"))).toBe("input_required");
    expect(taskStatusForReport(report("published"))).toBe("completed");
    expect(taskStatusForReport(report("cancelled"))).toBe("cancelled");
    expect(taskStatusForReport(report("failed"))).toBe("failed");
  });

  it("only exposes approval input while the Workflow waits", () => {
    const waiting = taskState(report("awaiting_approval"));
    const finished = taskState(report("published"));

    expect(waiting.status).toBe("input_required");
    expect(waiting.inputRequests).toBeDefined();
    expect(finished.status).toBe("completed");
    expect(finished.result).toBeDefined();
  });
});
