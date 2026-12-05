import { Client, type ClientConfig } from "pg";

export const CONNECTOR_ROLE_NAME = "stockroom_app";

const PLACEHOLDER_HOST = "ep-example-123456.ap-southeast-1.aws.neon.tech";
const PLACEHOLDER_PASSWORD = "replace-with-password";

function isLoopbackPgHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function isHyperdriveSocketHost(hostname: string): boolean {
  return (
    hostname === "hyperdrive.local" || hostname.endsWith(".hyperdrive.local")
  );
}

/**
 * Validates a PostgreSQL connection string and converts it into an explicit `pg`
 * `ClientConfig` that works across all three execution modes in Step 06:
 *
 * 1. **Cloudflare Hyperdrive (`*.hyperdrive.local`)**: Hyperdrive terminates and
 *    pools TLS connections upstream to Neon; inside the Worker isolate, `pg` speaks
 *    plain PostgreSQL wire protocol to Hyperdrive's socket with no `ssl` override.
 * 2. **Local loopback (`localhost` / `127.0.0.1`)**: Disables TLS when `sslmode`
 *    is omitted or `disable`.
 * 3. **Direct Neon TLS (`*.neon.tech`)**: Used by CLI migration/seed scripts and
 *    direct database tests. Strips `channel_binding=require` (unsupported by
 *    `workerd`'s `node:tls` shim) while enforcing `ssl: { rejectUnauthorized: true }`.
 */
export function buildPgClientConfig(
  rawConnectionString: string | undefined,
): ClientConfig {
  const trimmed = rawConnectionString?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "Database connection is not configured. Bind HYPERDRIVE in wrangler.jsonc (with CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .dev.vars for local dev) or set DATABASE_URL for CLI scripts.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "Database connection string is not a valid PostgreSQL URL (`postgresql://...`).",
    );
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      "Database connection string must start with `postgresql://` or `postgres://`.",
    );
  }

  if (
    parsed.hostname === PLACEHOLDER_HOST ||
    decodeURIComponent(parsed.password) === PLACEHOLDER_PASSWORD
  ) {
    throw new Error(
      "Database connection string still holds the placeholder value from `.dev.vars.example`. Replace it in `.dev.vars` with your real Neon branch connection string.",
    );
  }

  // Hyperdrive provides an internal `*.hyperdrive.local` proxy URL and manages
  // upstream TLS + connection pooling to Neon on behalf of the Worker.
  if (isHyperdriveSocketHost(parsed.hostname)) {
    return {
      connectionString: trimmed,
      connectionTimeoutMillis: 15_000,
      query_timeout: 20_000,
      application_name: "learn-mcp-step-06",
    };
  }

  const localHost = isLoopbackPgHost(parsed.hostname);
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  parsed.searchParams.delete("sslmode");
  parsed.searchParams.delete("channel_binding");

  return {
    connectionString: parsed.toString(),
    ssl:
      localHost && (sslMode === "disable" || !sslMode)
        ? false
        : { rejectUnauthorized: true },
    connectionTimeoutMillis: 15_000,
    query_timeout: 20_000,
    application_name: "learn-mcp-step-06",
  };
}

/**
 * Derives a `stockroom_app` least-privilege connection string from an owner URL
 * (preserving host, port, database name, and SSL query parameters) without logging
 * or exposing credentials.
 */
export function buildConnectorConnectionString(
  ownerConnectionString: string,
  connectorPassword: string,
  roleName: string = CONNECTOR_ROLE_NAME,
): string {
  const pwd = connectorPassword.trim();
  if (!pwd) {
    throw new Error("CONNECTOR_PASSWORD must be non-empty.");
  }
  const parsed = new URL(ownerConnectionString.trim());
  parsed.username = roleName;
  parsed.password = pwd;
  // Direct Neon pooler/compute connections use standard SCRAM-SHA-256 over TLS;
  // Hyperdrive also requires standard SCRAM without `channel_binding=require`.
  parsed.searchParams.delete("channel_binding");
  if (!isLoopbackPgHost(parsed.hostname) && !parsed.searchParams.has("sslmode")) {
    parsed.searchParams.set("sslmode", "require");
  }
  return parsed.toString();
}

/**
 * Resolves the database connection string for Worker tool calls.
 *
 * Production and `npm run dev` connect exclusively through Cloudflare Hyperdrive
 * (`env.HYPERDRIVE.connectionString`) as the `stockroom_app` (`NOBYPASSRLS`) role,
 * so the deployed Worker holds zero database secrets. `APP_DATABASE_URL` /
 * `DATABASE_URL` serve as fallbacks only during step setup or isolated test runs.
 */
export function resolveWorkerDbConnectionString(env: {
  HYPERDRIVE?: { connectionString: string };
  APP_DATABASE_URL?: string;
  DATABASE_URL?: string;
}): string | undefined {
  const hyperdriveUrl = env.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) {
    return hyperdriveUrl;
  }
  const appUrl = env.APP_DATABASE_URL?.trim();
  if (appUrl) {
    return appUrl;
  }
  const fallbackUrl = env.DATABASE_URL?.trim();
  return fallbackUrl || undefined;
}

/**
 * Opens a short-lived `pg.Client` for one request or CLI task, attaches an
 * `error` listener before connecting so a dropped socket logs cleanly instead of
 * crashing the Worker, runs `fn`, and always closes the client in `finally`.
 *
 * When backed by Hyperdrive, `client.connect()` and `client.end()` lease and
 * return a warm pooled connection at Cloudflare's edge rather than performing a
 * cold TCP + TLS + PostgreSQL handshake to Neon on every tool call.
 */
export async function withPgClient<T>(
  connectionString: string | undefined,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const config = buildPgClientConfig(connectionString);
  const client = new Client(config);
  let closing = false;

  client.on("error", (err) => {
    if (closing && err.message.includes("socket has been closed")) {
      return;
    }
    // Log only the error class/message — never connection strings or row contents (Lesson 19.10).
    console.error("[postgres-client] Unexpected connection error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {
      // Ignore close errors after the work has already completed or failed.
    });
  }
}

export interface TenantTransactionContext {
  /** Connection string from `env.HYPERDRIVE.connectionString` (or test connector URL). */
  connectionString: string | undefined;
  /** Company (`org_id`) strictly from the verified access token — never from tool input. */
  orgId: string;
}

/**
 * Runs `fn` inside a single PostgreSQL transaction scoped to `ctx.orgId` via
 * `set_config('app.tenant_id', $1, true)` (Book Lessons 19.8 & 19.9).
 *
 * Why every tool MUST go through `forTenant`:
 * 1. `BEGIN` + `set_config(..., $1, true)` sets `app.tenant_id` for **this transaction
 *    only** (`is_local = true`). When `COMMIT` or `ROLLBACK` runs, PostgreSQL clears
 *    the setting automatically, so a pooled Hyperdrive connection can never leak one
 *    company's `app.tenant_id` to the next caller.
 * 2. Every business table has `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK`
 *    comparing `org_id = current_setting('app.tenant_id', true)`. Any query executed
 *    outside `forTenant` sees zero rows and cannot insert rows (fails closed).
 * 3. Multi-statement writes such as `create_order` (`orders` + `order_items`) commit
 *    atomically or roll back together on any validation or constraint failure.
 */
export async function forTenant<T>(
  ctx: TenantTransactionContext,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const orgId = ctx.orgId.trim();
  if (!orgId) {
    throw new Error(
      "Refusing to open a tenant database transaction without a verified company ID (orgId).",
    );
  }

  return withPgClient(ctx.connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}
