import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleTasksRequest } from "../../src/tasks";
import type {
  SalesReportEnv,
  SalesReportStatusResult,
} from "../../src/sales-reports";
import type { TenantContext } from "../../src/tenant";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  cancelReport: vi.fn(),
  startReport: vi.fn(),
  approveReport: vi.fn(),
}));

vi.mock("../../src/sales-reports", () => ({
  getSalesReportStatus: mocks.getStatus,
  cancelSalesReport: mocks.cancelReport,
  startSalesReport: mocks.startReport,
  approveSalesReport: mocks.approveReport,
}));

const ctx: TenantContext = {
  orgId: "org_task_test",
  orgName: "Task Test Company",
  orgSlug: "task-test-company",
  userId: "user_task_test",
  userEmail: "user@example.com",
  userName: "Task Tester",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
  requestId: "request_task_test",
};

const env = {
  SALES_REPORT_WORKFLOW: {
    get: vi.fn(async () => ({ terminate: vi.fn(async () => undefined) })),
  },
} as unknown as SalesReportEnv;

function status(
  value: SalesReportStatusResult["status"],
): SalesReportStatusResult {
  return {
    reportId: "task-123",
    year: 2026,
    status: value,
    workflowStatus: "running",
    workflowError: null,
    currentStep: value,
    pagesProcessed: 1,
    ordersScanned: 10,
    currency: "PKR",
    requestedByUserId: ctx.userId,
    approvedByUserId: null,
    approvalDecision: null,
    approvalNote: null,
    refusalReason: null,
    errorMessage: value === "cancelled" ? "The MCP task was cancelled." : null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:01:00.000Z",
    publishedAt: null,
    finished: value === "cancelled",
    totals: null,
    summaryText: `Report ${value}`,
  };
}

describe("stateless Tasks request adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("advertises the final 2026-07-28 discovery wire shape", async () => {
    const response = await handleTasksRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "server/discover",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            },
          },
        }),
      }),
      env,
      ctx,
    );

    expect(response).not.toBeNull();
    expect(await response!.json()).toMatchObject({
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/tasks": {},
          },
        },
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "learn-mcp-step-20",
            version: "1.0.0",
          },
        },
      },
    });
  });

  it("does not reveal a task owned by another company", async () => {
    mocks.getStatus.mockResolvedValue(null);
    const response = await handleTasksRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tasks/get",
          params: { taskId: "foreign-task" },
        }),
      }),
      env,
      ctx,
    );

    expect(response).not.toBeNull();
    expect(await response!.json()).toMatchObject({
      error: { message: "Unknown task." },
    });
  });

  it("passes standard catalog methods through to the MCP SDK", async () => {
    for (const method of ["tools/list", "resources/list", "prompts/list"]) {
      const response = await handleTasksRequest(
        new Request("https://example.test/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: method, method }),
        }),
        env,
        ctx,
      );

      expect(response, `${method} must not be handled as a task request`).toBeNull();
    }
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it("marks the durable row cancelled and terminates the Workflow", async () => {
    mocks.getStatus.mockResolvedValueOnce(status("running")).mockResolvedValueOnce(status("cancelled"));
    mocks.cancelReport.mockResolvedValue(true);

    const response = await handleTasksRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/cancel",
          params: { taskId: "task-123" },
        }),
      }),
      env,
      ctx,
    );

    expect(mocks.cancelReport).toHaveBeenCalledWith(env, ctx, "task-123");
    expect(env.SALES_REPORT_WORKFLOW.get).toHaveBeenCalledWith("task-123");
    expect(response).not.toBeNull();
    expect((await response!.json()) as { result: { status: string } }).toMatchObject({
      result: { status: "cancelled" },
    });
  });
});

