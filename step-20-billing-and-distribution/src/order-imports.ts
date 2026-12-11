import type { Client } from "pg";
import { z } from "zod";
import {
  createTenantEnvelope,
  verifyTenantEnvelope,
  type DatabaseBindingName,
  type IsolationTier,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { assertPaidPlanAtRuntime } from "./billing";
import { withTenantDb, type TenantRouterBindings } from "./tenant-router";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-20-order-imports-dlq";

export const MAX_IMPORT_CSV_BYTES = 256_000;
export const MAX_IMPORT_ROWS = 2_000;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_FAILED_ROW_SAMPLES = 20;

export const REQUIRED_CSV_HEADERS = [
  "customer_id",
  "product_id",
  "quantity",
  "order_date",
  "status",
] as const;

export const ALLOWED_IMPORT_ORDER_STATUSES = [
  "pending",
  "paid",
  "shipped",
  "cancelled",
] as const;

export type ImportOrderStatus = (typeof ALLOWED_IMPORT_ORDER_STATUSES)[number];

export type ImportJobStatus =
  | "queued"
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "refused"
  | "failed";

export const orderImportBatchRowSchema = z.object({
  rowNumber: z.number().int().min(1),
  customerId: z.string(),
  productId: z.string(),
  quantity: z.string(),
  orderDate: z.string(),
  status: z.string(),
  unitPrice: z.string().optional(),
});

export type OrderImportBatchRow = z.infer<typeof orderImportBatchRowSchema>;

export const tenantEnvelopeSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
});

export const orderImportBatchMessageSchema = z.object({
  kind: z.literal("order-import-batch"),
  version: z.literal(1),
  importId: z.string().min(1),
  batchIndex: z.number().int().min(0),
  totalBatches: z.number().int().min(1),
  envelope: tenantEnvelopeSchema,
  rows: z.array(orderImportBatchRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});

export type OrderImportBatchMessage = z.infer<
  typeof orderImportBatchMessageSchema
>;

export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

export interface ParsedOrderImportCsv {
  headers: string[];
  rows: OrderImportBatchRow[];
  byteLength: number;
}

export interface StartBulkOrderImportResult {
  importId: string;
  status: "queued";
  totalRows: number;
  totalBatches: number;
  batchSize: number;
  queueName: string;
}

export interface FailedRowSample {
  rowNumber: number;
  reason: string;
}

export interface FailureReasonSummary {
  reason: string;
  count: number;
}

export interface ImportStatusResult {
  importId: string;
  status: ImportJobStatus;
  finished: boolean;
  totalRows: number;
  totalBatches: number;
  rowsDone: number;
  rowsSucceeded: number;
  rowsFailed: number;
  rowsRemaining: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  failedRowsSample: FailedRowSample[];
  failedRowsTruncated: boolean;
  failureSummary: FailureReasonSummary[];
}

export interface OrderImportEnv extends TenantRouterBindings {
  DB: D1Database;
  ORDER_IMPORTS_QUEUE: Queue<OrderImportBatchMessage>;
}

/**
 * Minimal RFC 4180 CSV parser that supports quoted fields, escaped quotes (`""`),
 * CRLF/LF line endings, and UTF-8 BOM. Rejects unclosed quotes with a clear error.
 */
function parseCsvRecords(rawText: string): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length > 0) {
        throw new ImportValidationError(
          `Malformed CSV: unexpected quote character mid-field on line ${records.length + 1}.`,
        );
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new ImportValidationError(
      "Malformed CSV: unclosed quoted field at end of input.",
    );
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  return records.filter((r) => r.some((cell) => cell.trim().length > 0));
}

/**
 * Validates CSV size, header columns, and row count. Individual row data errors
 * (bad date, unknown customer/product, invalid quantity) are intentionally left
 * for the queue consumer so valid rows succeed while bad rows are reported.
 */
export function parseOrderImportCsv(csvText: string): ParsedOrderImportCsv {
  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength === 0 || csvText.trim().length === 0) {
    throw new ImportValidationError(
      "CSV input is empty. Provide a header row (customer_id,product_id,quantity,order_date,status) followed by at least one data row.",
    );
  }
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    throw new ImportValidationError(
      `CSV payload is ${byteLength.toLocaleString("en-US")} bytes, which exceeds the ${MAX_IMPORT_CSV_BYTES.toLocaleString("en-US")}-byte (${Math.round(MAX_IMPORT_CSV_BYTES / 1000)} KB) tool-argument limit. ` +
        "Split the file into smaller chunks and call bulk_import_orders once per chunk (direct large-file uploads via MCP File Uploads will remove this limit once supported by clients).",
    );
  }

  const records = parseCsvRecords(csvText);
  if (records.length < 2) {
    throw new ImportValidationError(
      "CSV must include a header row and at least one data row.",
    );
  }

  const rawHeader = records[0] ?? [];
  const normalizedHeaders = rawHeader.map((h) => h.trim().toLowerCase());
  const headerIndex = new Map<string, number>();
  for (let i = 0; i < normalizedHeaders.length; i += 1) {
    const name = normalizedHeaders[i];
    if (name && !headerIndex.has(name)) {
      headerIndex.set(name, i);
    }
  }

  const missingHeaders = REQUIRED_CSV_HEADERS.filter(
    (required) => !headerIndex.has(required),
  );
  if (missingHeaders.length > 0) {
    throw new ImportValidationError(
      `CSV header is missing required column(s): ${missingHeaders.join(", ")}. ` +
        `Expected header: ${REQUIRED_CSV_HEADERS.join(",")} (optional: unit_price).`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `CSV contains ${dataRecords.length} data rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import. Split the file into smaller chunks.`,
    );
  }

  const customerIdx = headerIndex.get("customer_id")!;
  const productIdx = headerIndex.get("product_id")!;
  const quantityIdx = headerIndex.get("quantity")!;
  const orderDateIdx = headerIndex.get("order_date")!;
  const statusIdx = headerIndex.get("status")!;
  const unitPriceIdx = headerIndex.get("unit_price");

  const rows: OrderImportBatchRow[] = dataRecords.map((cells, idx) => {
    const unitPriceRaw =
      unitPriceIdx !== undefined ? (cells[unitPriceIdx] ?? "").trim() : "";
    return {
      rowNumber: idx + 1,
      customerId: (cells[customerIdx] ?? "").trim(),
      productId: (cells[productIdx] ?? "").trim(),
      quantity: (cells[quantityIdx] ?? "").trim(),
      orderDate: (cells[orderDateIdx] ?? "").trim(),
      status: (cells[statusIdx] ?? "").trim().toLowerCase(),
      ...(unitPriceRaw.length > 0 ? { unitPrice: unitPriceRaw } : {}),
    };
  });

  return {
    headers: normalizedHeaders,
    rows,
    byteLength,
  };
}

function generateImportId(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randBytes = new Uint8Array(4);
  crypto.getRandomValues(randBytes);
  const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `IMP-${datePart}-${hex}`;
}

export function splitIntoBatches<T>(items: T[], batchSize: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * Producer path for `bulk_import_orders`:
 * 1. Verifies caller has `admin` role.
 * 2. Validates CSV header and size limits.
 * 3. Creates the `public.imports` row in Neon under the caller's tenant context.
 * 4. Splits rows into batches of 50, wraps each in the verified `TenantEnvelope`,
 *    and sends them to `learn-mcp-step-20-order-imports`.
 */
export async function startBulkOrderImport(
  env: OrderImportEnv,
  ctx: TenantContext,
  csvText: string,
): Promise<StartBulkOrderImportResult> {
  if (ctx.role !== "admin") {
    throw new ImportValidationError(
      "Forbidden: bulk_import_orders requires the 'admin' role in your company.",
    );
  }

  const parsed = parseOrderImportCsv(csvText);
  const batches = splitIntoBatches(parsed.rows, IMPORT_BATCH_SIZE);
  const importId = generateImportId();
  const envelope = createTenantEnvelope(ctx);

  await withTenantDb(env, ctx, async (client) => {
    await client.query(
      `INSERT INTO public.imports (
         org_id, import_id, user_id, status, total_rows, total_batches
       )
       VALUES ($1, $2, $3, 'queued', $4, $5)`,
      [ctx.orgId, importId, ctx.userId, parsed.rows.length, batches.length],
    );
  });

  const messages: MessageSendRequest<OrderImportBatchMessage>[] = batches.map(
    (rows, batchIndex) => ({
      body: {
        kind: "order-import-batch",
        version: 1,
        importId,
        batchIndex,
        totalBatches: batches.length,
        envelope,
        rows,
      },
    }),
  );

  try {
    // Cloudflare Queues sendBatch accepts up to 100 messages per call.
    for (let i = 0; i < messages.length; i += 100) {
      await env.ORDER_IMPORTS_QUEUE.sendBatch(messages.slice(i, i + 100));
    }
  } catch (err) {
    await withTenantDb(env, ctx, async (client) => {
      await client.query(
        `UPDATE public.imports
         SET status = 'failed',
             refusal_reason = $3,
             updated_at = now(),
             completed_at = now()
         WHERE org_id = $1 AND import_id = $2`,
        [
          ctx.orgId,
          importId,
          "Failed to enqueue import batches onto Cloudflare Queues.",
        ],
      );
    }).catch(() => {
      // Preserve original queue error if status update also fails.
    });
    throw err;
  }

  return {
    importId,
    status: "queued",
    totalRows: parsed.rows.length,
    totalBatches: batches.length,
    batchSize: IMPORT_BATCH_SIZE,
    queueName: ORDER_IMPORTS_QUEUE_NAME,
  };
}

function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [yStr, mStr, dStr] = value.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

interface ValidatedImportRow {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantity: number;
  orderDate: string;
  status: ImportOrderStatus;
  unitPrice: number;
}

function validateImportRow(
  row: OrderImportBatchRow,
  knownCustomers: Set<string>,
  knownProducts: Map<string, { catalogPrice: number; active: boolean }>,
): { ok: true; value: ValidatedImportRow } | { ok: false; reason: string } {
  if (!row.customerId) {
    return { ok: false, reason: "Missing customer_id." };
  }
  if (!knownCustomers.has(row.customerId)) {
    return {
      ok: false,
      reason: `Unknown customer_id '${row.customerId}' in this company.`,
    };
  }

  if (!row.productId) {
    return { ok: false, reason: "Missing product_id." };
  }
  const product = knownProducts.get(row.productId);
  if (!product) {
    return {
      ok: false,
      reason: `Unknown product_id '${row.productId}' in this company.`,
    };
  }
  if (!product.active) {
    return {
      ok: false,
      reason: `Product '${row.productId}' is inactive and cannot be ordered.`,
    };
  }

  if (!/^\d+$/.test(row.quantity)) {
    return {
      ok: false,
      reason: `Invalid quantity '${row.quantity}' (must be a positive integer).`,
    };
  }
  const quantity = Number.parseInt(row.quantity, 10);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100_000) {
    return {
      ok: false,
      reason: `Quantity '${row.quantity}' out of allowed range (1 to 100,000).`,
    };
  }

  if (!isValidIsoCalendarDate(row.orderDate)) {
    return {
      ok: false,
      reason: `Invalid order_date '${row.orderDate}' (expected valid YYYY-MM-DD date).`,
    };
  }

  const normalizedStatus = row.status.toLowerCase();
  if (
    !(ALLOWED_IMPORT_ORDER_STATUSES as readonly string[]).includes(
      normalizedStatus,
    )
  ) {
    return {
      ok: false,
      reason: `Invalid status '${row.status}' (must be pending, paid, shipped, or cancelled).`,
    };
  }

  let unitPrice = product.catalogPrice;
  if (row.unitPrice !== undefined && row.unitPrice.length > 0) {
    const parsedPrice = Number(row.unitPrice);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return {
        ok: false,
        reason: `Invalid unit_price '${row.unitPrice}' (must be a non-negative number).`,
      };
    }
    unitPrice = Math.round(parsedPrice * 100) / 100;
  }

  return {
    ok: true,
    value: {
      rowNumber: row.rowNumber,
      customerId: row.customerId,
      productId: row.productId,
      quantity,
      orderDate: row.orderDate,
      status: normalizedStatus as ImportOrderStatus,
      unitPrice,
    },
  };
}

/**
 * Classifies errors into transient (retry the queue message) vs permanent.
 * Transient errors include network/Hyperdrive hiccups, connection drops,
 * Postgres serialization/deadlock errors, and connection-pool saturation.
 */
export function isTransientQueueError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return true;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (typeof pgCode === "string") {
    if (
      pgCode === "40001" || // serialization_failure
      pgCode === "40P01" || // deadlock_detected
      pgCode === "53300" || // too_many_connections
      pgCode === "57P01" || // admin_shutdown
      pgCode === "57P03" || // cannot_connect_now
      pgCode === "08000" || // connection_exception
      pgCode === "08003" || // connection_does_not_exist
      pgCode === "08006" // connection_failure
    ) {
      return true;
    }
    // Data/schema/constraint errors (22xxx, 23xxx, 42xxx) are permanent.
    if (
      pgCode.startsWith("22") ||
      pgCode.startsWith("23") ||
      pgCode.startsWith("42")
    ) {
      return false;
    }
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("connection terminated") ||
    msg.includes("connection closed") ||
    msg.includes("hyperdrive") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("simulated transient")
  );
}

/**
 * Looks up a tenant's database routing target in D1 even when the caller was
 * removed or demoted, strictly so the consumer can mark the import `refused`
 * (or finalize DLQ rows) without writing any business order data.
 */
async function lookupTenantDbTarget(
  db: D1Database,
  orgId: string,
): Promise<Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> | null> {
  const row = await db
    .prepare(
      `SELECT
         o."id" AS orgId,
         COALESCE(t."tier", 'shared') AS tier,
         COALESCE(t."database_binding", 'HYPERDRIVE') AS databaseBinding
       FROM "organization" o
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{
      orgId: string;
      tier: string;
      databaseBinding: string;
    }>();

  if (!row) {
    return null;
  }

  const tier: IsolationTier =
    row.tier === "enterprise" ? "enterprise" : "shared";
  const databaseBinding: DatabaseBindingName =
    row.databaseBinding === "HYPERDRIVE_ENTERPRISE"
      ? "HYPERDRIVE_ENTERPRISE"
      : tier === "enterprise"
        ? "HYPERDRIVE_ENTERPRISE"
        : "HYPERDRIVE";

  return { orgId: row.orgId, tier, databaseBinding };
}

async function markImportRefused(
  env: OrderImportEnv,
  envelope: TenantEnvelope,
  importId: string,
  reason: string,
): Promise<void> {
  const target = await lookupTenantDbTarget(env.DB, envelope.orgId);
  if (!target) {
    return;
  }
  await withTenantDb(env, target, async (client) => {
    await client.query(
      `UPDATE public.imports
       SET status = 'refused',
           refusal_reason = $3,
           updated_at = now(),
           completed_at = COALESCE(completed_at, now())
       WHERE org_id = $1
         AND import_id = $2
         AND user_id = $4`,
      [envelope.orgId, importId, reason, envelope.userId],
    );
  });
}

async function recomputeImportTotals(
  client: Client,
  orgId: string,
  importId: string,
  totalRows: number,
): Promise<{ rowsSucceeded: number; rowsFailed: number; status: ImportJobStatus }> {
  const countsResult = await client.query<{
    succeeded_count: string;
    failed_count: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'succeeded')::text AS succeeded_count,
       COUNT(*) FILTER (WHERE status = 'failed')::text AS failed_count
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );

  const rowsSucceeded = Number(countsResult.rows[0]?.succeeded_count ?? "0");
  const rowsFailed = Number(countsResult.rows[0]?.failed_count ?? "0");
  const rowsDone = rowsSucceeded + rowsFailed;
  const finished = rowsDone >= totalRows;

  let nextStatus: ImportJobStatus = "processing";
  if (finished) {
    if (rowsFailed === 0) {
      nextStatus = "completed";
    } else if (rowsSucceeded === 0) {
      nextStatus = "failed";
    } else {
      nextStatus = "completed_with_errors";
    }
  }

  await client.query(
    `UPDATE public.imports
     SET rows_succeeded = $3,
         rows_failed = $4,
         status = $5,
         updated_at = now(),
         completed_at = CASE WHEN $6 THEN COALESCE(completed_at, now()) ELSE NULL END
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, rowsSucceeded, rowsFailed, nextStatus, finished],
  );

  return { rowsSucceeded, rowsFailed, status: nextStatus };
}

/**
 * Processes one validated message from `learn-mcp-step-20-order-imports`.
 * Exported so Vitest tests can also invoke it directly for deterministic
 * at-least-once delivery and mid-import authority-revocation tests.
 */
export async function processOrderImportBatchMessage(
  env: OrderImportEnv,
  rawBody: unknown,
): Promise<{
  outcome: "processed" | "refused" | "ignored";
  reason?: string;
}> {
  const parsed = orderImportBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      outcome: "ignored",
      reason: `Invalid queue message schema: ${parsed.error.issues[0]?.message ?? "unknown error"}`,
    };
  }

  const message = parsed.data;
  const { envelope, importId, rows } = message;

  // 1. Authority at run time (Book Lesson 18.14): re-verify live membership and
  //    role in D1 before touching any tenant business data.
  const liveCtx = await verifyTenantEnvelope(env.DB, envelope);
  if (!liveCtx) {
    const reason =
      "Import refused at run time: caller is no longer an active member of this company (or the company has been closed).";
    await markImportRefused(env, envelope, importId, reason);
    return { outcome: "refused", reason };
  }

  if (liveCtx.role !== "admin") {
    const reason =
      `Import refused at run time: caller role is now '${liveCtx.role}'; bulk order imports require the 'admin' role.`;
    await markImportRefused(env, envelope, importId, reason);
    return { outcome: "refused", reason };
  }
  try {
    await assertPaidPlanAtRuntime(env, liveCtx);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Import refused: the company's paid plan is no longer active.";
    await markImportRefused(env, envelope, importId, reason);
    return { outcome: "refused", reason };
  }

  // 2. Tenant-scoped transactional write via the Step 7 tenant router (RLS active).
  return withTenantDb(env, liveCtx, async (client) => {
    const importRes = await client.query<{
      import_id: string;
      user_id: string;
      status: ImportJobStatus;
      total_rows: number;
    }>(
      `SELECT import_id, user_id, status, total_rows
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [liveCtx.orgId, importId],
    );

    const importRow = importRes.rows[0];
    if (!importRow) {
      // Import does not exist in this company (cross-tenant mismatch). Write nothing.
      return {
        outcome: "ignored" as const,
        reason: `Import '${importId}' does not belong to company '${liveCtx.orgId}'.`,
      };
    }

    if (importRow.user_id !== liveCtx.userId) {
      return {
        outcome: "ignored" as const,
        reason: `Import '${importId}' was not started by user '${liveCtx.userId}'.`,
      };
    }

    if (importRow.status === "refused") {
      return {
        outcome: "refused" as const,
        reason: "Import was already refused by an earlier batch.",
      };
    }

    if (importRow.status === "queued") {
      await client.query(
        `UPDATE public.imports
         SET status = 'processing', updated_at = now()
         WHERE org_id = $1 AND import_id = $2`,
        [liveCtx.orgId, importId],
      );
    }

    // Load this company's valid customers and products under RLS.
    const [customersRes, productsRes] = await Promise.all([
      client.query<{ customer_id: string }>(
        `SELECT customer_id FROM public.customers WHERE org_id = $1`,
        [liveCtx.orgId],
      ),
      client.query<{
        product_id: string;
        catalog_price: string;
        active: boolean;
      }>(
        `SELECT product_id, catalog_price::text AS catalog_price, active
         FROM public.products
         WHERE org_id = $1`,
        [liveCtx.orgId],
      ),
    ]);

    const knownCustomers = new Set(customersRes.rows.map((r) => r.customer_id));
    const knownProducts = new Map<
      string,
      { catalogPrice: number; active: boolean }
    >();
    for (const p of productsRes.rows) {
      knownProducts.set(p.product_id, {
        catalogPrice: Number(p.catalog_price),
        active: p.active,
      });
    }

    for (const row of rows) {
      const validated = validateImportRow(row, knownCustomers, knownProducts);
      if (!validated.ok) {
        await client.query(
          `INSERT INTO public.import_row_results (
             org_id, import_id, row_number, status, error_reason
           )
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [liveCtx.orgId, importId, row.rowNumber, validated.reason],
        );
        continue;
      }

      const v = validated.value;
      const orderId = `${importId}-R${v.rowNumber}`;

      // Idempotent order insert keyed by `(org_id, order_id)` AND
      // `(org_id, import_id, import_row_number)`.
      await client.query(
        `INSERT INTO public.orders (
           org_id, order_id, customer_id, order_date, status, import_id, import_row_number
         )
         VALUES ($1, $2, $3, $4::date, $5, $6, $7)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [
          liveCtx.orgId,
          orderId,
          v.customerId,
          v.orderDate,
          v.status,
          importId,
          v.rowNumber,
        ],
      );

      await client.query(
        `INSERT INTO public.order_items (
           org_id, order_id, product_id, quantity, unit_price
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [liveCtx.orgId, orderId, v.productId, v.quantity, v.unitPrice],
      );

      await client.query(
        `INSERT INTO public.import_row_results (
           org_id, import_id, row_number, status, order_id
         )
         VALUES ($1, $2, $3, 'succeeded', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [liveCtx.orgId, importId, v.rowNumber, orderId],
      );
    }

    await recomputeImportTotals(
      client,
      liveCtx.orgId,
      importId,
      importRow.total_rows,
    );

    return { outcome: "processed" as const };
  });
}

/**
 * Dead-letter queue consumer for `learn-mcp-step-20-order-imports-dlq`.
 * Marks every row in a dead-lettered batch as `failed` with a clear reason so
 * the parent import finishes instead of waiting forever (Cloudflare deletes
 * unconsumed DLQ messages after 4 days).
 */
export async function processDeadLetterImportMessage(
  env: OrderImportEnv,
  rawBody: unknown,
  dlqReason = "Batch exhausted queue retries and was moved to the dead-letter queue.",
): Promise<{ outcome: "marked_failed" | "ignored" }> {
  const parsed = orderImportBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    return { outcome: "ignored" };
  }

  const { envelope, importId, rows } = parsed.data;
  const target = await lookupTenantDbTarget(env.DB, envelope.orgId);
  if (!target) {
    return { outcome: "ignored" };
  }

  return withTenantDb(env, target, async (client) => {
    const importRes = await client.query<{
      import_id: string;
      user_id: string;
      status: ImportJobStatus;
      total_rows: number;
    }>(
      `SELECT import_id, user_id, status, total_rows
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [envelope.orgId, importId],
    );

    const importRow = importRes.rows[0];
    if (
      !importRow ||
      importRow.user_id !== envelope.userId ||
      importRow.status === "refused"
    ) {
      return { outcome: "ignored" as const };
    }

    for (const row of rows) {
      await client.query(
        `INSERT INTO public.import_row_results (
           org_id, import_id, row_number, status, error_reason
         )
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [envelope.orgId, importId, row.rowNumber, dlqReason],
      );
    }

    await recomputeImportTotals(
      client,
      envelope.orgId,
      importId,
      importRow.total_rows,
    );

    return { outcome: "marked_failed" as const };
  });
}

/**
 * Top-level Cloudflare Worker `queue()` handler for both the main import queue
 * and its dead-letter queue.
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<OrderImportBatchMessage>,
  env: OrderImportEnv,
): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORTS_DLQ_NAME;

  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        await processDeadLetterImportMessage(env, msg.body);
        msg.ack();
      } else {
        await processOrderImportBatchMessage(env, msg.body);
        msg.ack();
      }
    } catch (err) {
      if (isDlq) {
        // Retry once on transient error; otherwise ack to avoid infinite DLQ loops.
        if (isTransientQueueError(err) && msg.attempts < 2) {
          msg.retry({ delaySeconds: 5 });
        } else {
          console.error(
            `[order-imports-dlq] Failed to finalize dead-lettered message ${msg.id}:`,
            err,
          );
          msg.ack();
        }
        continue;
      }

      if (isTransientQueueError(err)) {
        const delaySeconds = Math.min(30, 2 ** Math.max(1, msg.attempts));
        console.warn(
          `[order-imports] Transient error on message ${msg.id} (attempt ${msg.attempts}); retrying in ${delaySeconds}s:`,
          err instanceof Error ? err.message : String(err),
        );
        msg.retry({ delaySeconds });
      } else {
        console.error(
          `[order-imports] Non-transient error on message ${msg.id}; marking batch rows failed:`,
          err,
        );
        await processDeadLetterImportMessage(
          env,
          msg.body,
          `Permanent processing error: ${err instanceof Error ? err.message : "unexpected error"}`,
        ).catch(() => {
          // Best-effort failure recording.
        });
        msg.ack();
      }
    }
  }
}

/**
 * Reads import progress and summarized failure reasons strictly for the
 * signed-in user's own import inside their verified company (RLS + user_id).
 */
export async function getImportStatus(
  env: TenantRouterBindings,
  ctx: TenantContext,
  importId: string,
): Promise<ImportStatusResult | null> {
  return withTenantDb(env, ctx, async (client) => {
    const res = await client.query<{
      import_id: string;
      status: ImportJobStatus;
      total_rows: number;
      total_batches: number;
      rows_succeeded: number;
      rows_failed: number;
      refusal_reason: string | null;
      created_at: Date | string;
      updated_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT
         import_id,
         status,
         total_rows,
         total_batches,
         rows_succeeded,
         rows_failed,
         refusal_reason,
         created_at,
         updated_at,
         completed_at
       FROM public.imports
       WHERE org_id = $1
         AND import_id = $2
         AND user_id = $3
       LIMIT 1`,
      [ctx.orgId, importId, ctx.userId],
    );

    const row = res.rows[0];
    if (!row) {
      return null;
    }

    const [sampleRes, summaryRes] = await Promise.all([
      client.query<{ row_number: number; error_reason: string | null }>(
        `SELECT row_number, error_reason
         FROM public.import_row_results
         WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
         ORDER BY row_number ASC
         LIMIT $3`,
        [ctx.orgId, importId, MAX_FAILED_ROW_SAMPLES],
      ),
      client.query<{ reason: string; count: string }>(
        `SELECT COALESCE(error_reason, 'Unknown error') AS reason, COUNT(*)::text AS count
         FROM public.import_row_results
         WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
         GROUP BY COALESCE(error_reason, 'Unknown error')
         ORDER BY COUNT(*) DESC, reason ASC
         LIMIT 10`,
        [ctx.orgId, importId],
      ),
    ]);

    const rowsDone = row.rows_succeeded + row.rows_failed;
    const rowsRemaining = Math.max(0, row.total_rows - rowsDone);
    const finished =
      row.status === "completed" ||
      row.status === "completed_with_errors" ||
      row.status === "refused" ||
      row.status === "failed";

    const toIso = (d: Date | string | null): string | null =>
      d === null ? null : d instanceof Date ? d.toISOString() : String(d);

    return {
      importId: row.import_id,
      status: row.status,
      finished,
      totalRows: row.total_rows,
      totalBatches: row.total_batches,
      rowsDone,
      rowsSucceeded: row.rows_succeeded,
      rowsFailed: row.rows_failed,
      rowsRemaining,
      refusalReason: row.refusal_reason,
      createdAt: toIso(row.created_at) ?? "",
      updatedAt: toIso(row.updated_at) ?? "",
      completedAt: toIso(row.completed_at),
      failedRowsSample: sampleRes.rows.map((r) => ({
        rowNumber: r.row_number,
        reason: r.error_reason ?? "Unknown error",
      })),
      failedRowsTruncated: row.rows_failed > sampleRes.rows.length,
      failureSummary: summaryRes.rows.map((r) => ({
        reason: r.reason,
        count: Number(r.count),
      })),
    };
  });
}

