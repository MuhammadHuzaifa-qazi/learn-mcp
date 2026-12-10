import { z } from "zod";
import {
  approveSalesReport,
  cancelSalesReport,
  getSalesReportStatus,
  startSalesReport,
  type SalesReportEnv,
  type SalesReportStatusResult,
} from "./sales-reports";
import type { TenantContext } from "./tenant";

const TASK_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
const TASK_TTL_MS = 2 * 24 * 60 * 60 * 1_000;
const POLL_INTERVAL_MS = 2_000;

type JsonRecord = Record<string, unknown>;
type JsonRpcRequest = {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
    },
  });
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function paramsOf(request: JsonRpcRequest): JsonRecord {
  return asRecord(request.params) ?? {};
}

function hasTasksCapability(request: JsonRpcRequest): boolean {
  const params = paramsOf(request);
  const meta = asRecord(params._meta);
  const clientCapabilities = asRecord(meta?.[CLIENT_CAPABILITIES_META]);
  const extensions = asRecord(clientCapabilities?.extensions);
  return Boolean(extensions?.[TASK_EXTENSION]);
}

function taskIdOf(request: JsonRpcRequest): string | null {
  const taskId = paramsOf(request).taskId;
  return typeof taskId === "string" && taskId.trim() ? taskId.trim() : null;
}

export function taskStatusForReport(
  report: SalesReportStatusResult,
): "working" | "input_required" | "completed" | "failed" | "cancelled" {
  if (report.status === "published") return "completed";
  if (report.status === "cancelled") return "cancelled";
  if (report.status === "running") return "working";
  if (report.status === "awaiting_approval") return "input_required";
  return "failed";
}

function taskResult(report: SalesReportStatusResult): JsonRecord {
  return {
    content: [{ type: "text", text: report.summaryText }],
    structuredContent: report,
  };
}

export function taskState(report: SalesReportStatusResult): JsonRecord {
  const status = taskStatusForReport(report);
  const state: JsonRecord = {
    taskId: report.reportId,
    status,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    // MCP Tasks uses the explicit wire names from the extension schema.
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    statusMessage: report.summaryText,
  };

  if (status === "input_required") {
    state.inputRequests = {
      approval: {
        type: "elicitation",
        elicitation: {
          mode: "form",
          message:
            "This report is ready and needs the task starter's approval before it can be published.",
          requestedSchema: {
            type: "object",
            properties: {
              approve: {
                type: "boolean",
                description: "Approve and publish the completed sales report.",
              },
              note: {
                type: "string",
                maxLength: 1_000,
                description: "Optional approval or rejection note.",
              },
            },
            required: ["approve"],
          },
        },
      },
    };
  }

  if (status === "completed") {
    state.result = taskResult(report);
  }
  if (status === "failed" || status === "cancelled") {
    state.error = {
      code: status === "cancelled" ? -32800 : -32000,
      message: report.errorMessage ?? report.refusalReason ?? report.summaryText,
    };
  }
  return state;
}

function inputResponseOf(request: JsonRpcRequest): JsonRecord | null {
  const params = paramsOf(request);
  const responses = asRecord(params.inputResponses);
  const approval = asRecord(responses?.approval);
  return approval;
}

/**
 * Stateless MCP Tasks adapter for the Step 15 Worker.
 *
 * The SDK's standard request union intentionally does not install Tasks
 * handlers yet, so this adapter lives at the fetch boundary. It stores no task
 * state in memory: the report row and Workflow instance are the durable record.
 */
export async function handleTasksRequest(
  request: Request,
  env: SalesReportEnv,
  ctx: TenantContext,
): Promise<Response | null> {
  if (request.method !== "POST") return null;

  const body = (await request.clone().json().catch(() => null)) as
    | JsonRpcRequest
    | null;
  if (!body || typeof body.method !== "string") return null;

  if (body.method === "server/discover") {
    return rpcResult(body.id, {
      // The final 2026-07-28 discovery wire format advertises the versions
      // supported by this endpoint, rather than a singular protocolVersion.
      supportedVersions: ["2026-07-28"],
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        extensions: {
          [TASK_EXTENSION]: {},
          "io.modelcontextprotocol/events": { listChanged: false },
        },
      },
      _meta: {
        // In the final wire format server identity lives in result._meta.
        "io.modelcontextprotocol/serverInfo": {
          name: "learn-mcp-step-18",
          version: "1.0.0",
        },
      },
    });
  }

  if (body.method === "tools/call") {
    if (!hasTasksCapability(body)) return null;
    const params = paramsOf(body);
    if (params.name !== "start_sales_report") return null;

    const argumentsRecord = asRecord(params.arguments) ?? {};
    const parsed = z
      .object({ year: z.number().int().min(2000).max(2100) })
      .safeParse(argumentsRecord);
    if (!parsed.success) {
      return rpcError(body.id, -32602, "A valid report year is required.");
    }

    try {
      const started = await startSalesReport(env, ctx, parsed.data.year);
      const report = await getSalesReportStatus(env, ctx, started.reportId);
      if (!report) {
        return rpcError(body.id, -32000, "The new report task could not be read.");
      }
      return rpcResult(body.id, {
        resultType: "task",
        task: {
          ...taskState(report),
          _meta: { ui: { resourceUri: "ui://widgets/task-status.html" } },
        },
      });
    } catch (error) {
      return rpcError(
        body.id,
        -32000,
        error instanceof Error ? error.message : "Could not start the report task.",
      );
    }
  }

  // All other MCP methods (tools/list, resources/list, prompts/list, etc.)
  // belong to the standard SDK handler and must pass through untouched.
  // Only the four Tasks methods below carry a taskId.
  const taskMethods = new Set([
    "tasks/get",
    "tasks/result",
    "tasks/update",
    "tasks/cancel",
  ]);
  if (!taskMethods.has(body.method)) return null;

  const taskId = taskIdOf(body);
  if (!taskId) {
    return rpcError(body.id, -32602, "A string taskId is required.");
  }

  const report = await getSalesReportStatus(env, ctx, taskId);
  if (!report) {
    return rpcError(body.id, -32602, "Unknown task.");
  }

  if (body.method === "tasks/get") {
    return rpcResult(body.id, taskState(report));
  }

  if (body.method === "tasks/result") {
    const status = taskStatusForReport(report);
    if (status === "completed") return rpcResult(body.id, taskResult(report));
    if (status === "failed" || status === "cancelled") {
      return rpcError(
        body.id,
        status === "cancelled" ? -32800 : -32000,
        report.errorMessage ?? report.refusalReason ?? report.summaryText,
      );
    }
    return rpcError(body.id, -32001, "The task has not completed yet.");
  }

  if (body.method === "tasks/update") {
    const response = inputResponseOf(body);
    if (!response) {
      return rpcError(body.id, -32602, "An approval input response is required.");
    }
    if (report.status !== "awaiting_approval") {
      return rpcResult(body.id, {});
    }
    if (report.requestedByUserId !== ctx.userId) {
      return rpcError(body.id, -32602, "Only the user who started this task may answer it.");
    }
    if (ctx.role !== "admin") {
      return rpcError(body.id, -32602, "The task starter must still be a company admin.");
    }

    const approve = response.approve;
    if (typeof approve !== "boolean") {
      return rpcError(body.id, -32602, "The approval response must contain a boolean approve field.");
    }
    const note = typeof response.note === "string" ? response.note : undefined;
    try {
      await approveSalesReport(env, ctx, {
        reportId: taskId,
        approve,
        ...(note ? { note } : {}),
      });
      return rpcResult(body.id, {});
    } catch (error) {
      return rpcError(
        body.id,
        -32000,
        error instanceof Error ? error.message : "Could not update the task.",
      );
    }
  }

  if (body.method === "tasks/cancel") {
    const changed = await cancelSalesReport(env, ctx, taskId);
    if (changed) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        await instance.terminate();
      } catch {
        // The durable row is already cancelled. A completed/expired Workflow
        // may reject termination, which is safe and idempotent here.
      }
    }
    const cancelled = await getSalesReportStatus(env, ctx, taskId);
    return rpcResult(body.id, cancelled ? taskState(cancelled) : {});
  }

  return null;
}

