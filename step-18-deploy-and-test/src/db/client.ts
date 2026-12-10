import { Client, type ClientConfig } from "pg";

export const CONNECTOR_ROLE_NAME = "stockroom_app";
export const DEDICATED_ENTERPRISE_DB_NAME = "stockroom_enterprise";

const PLACEHOLDER_HOST = "ep-example-123456.ap-southeast-1.aws.neon.tech";
const PLACEHOLDER_PROD_HOST = "ep-prod-example-123456.ap-southeast-1.aws.neon.tech";
const GENERIC_PLACEHOLDER_HOST = "ep-example.neon.tech";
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
    hostname === "hyperdrive.local" ||
    hostname.endsWith(".hyperdrive.local") ||
    !hostname.includes(".")
  );
}

export function isPlaceholderPostgresUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return true;
  }
  return (
    trimmed.includes(PLACEHOLDER_HOST) ||
    trimmed.includes(PLACEHOLDER_PROD_HOST) ||
    trimmed.includes(GENERIC_PLACEHOLDER_HOST) ||
    trimmed.includes(PLACEHOLDER_PASSWORD)
  );
}

/**
 * Derives a dedicated enterprise database URL (`stockroom_enterprise`) on the
 * same Neon branch when an explicit `ENTERPRISE_DATABASE_URL` is not set.
 */
export function deriveDedicatedDatabaseUrl(
  sharedOwnerConnectionString: string,
  dedicatedDbName: string = DEDICATED_ENTERPRISE_DB_NAME,
): string {
  const parsed = new URL(sharedOwnerConnectionString.trim());
  parsed.pathname = `/${dedicatedDbName}`;
  return parsed.toString();
}

/**
 * Validates a PostgreSQL connection string and converts it into an explicit `pg`
 * `ClientConfig` across Cloudflare Hyperdrive (`*.hyperdrive.local`), local loopback,
 * and direct Neon TLS (`*.neon.tech` for CLI migrations and isolated test setup).
 */
export function buildPgClientConfig(
  rawConnectionString: string | undefined,
  options: { viaHyperdrive?: boolean } = {},
): ClientConfig {
  const trimmed = rawConnectionString?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "Database connection is not configured. Bind HYPERDRIVE / HYPERDRIVE_ENTERPRISE in cloudflare.config.ts (with local Hyperdrive connection strings in .dev.vars for local dev) or set DATABASE_URL for CLI scripts.",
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
    parsed.hostname === PLACEHOLDER_PROD_HOST ||
    parsed.hostname === GENERIC_PLACEHOLDER_HOST ||
    decodeURIComponent(parsed.password) === PLACEHOLDER_PASSWORD
  ) {
    throw new Error(
      "Database connection string still holds the placeholder value from `.dev.vars.example`. Replace it in `.dev.vars` with your real Neon branch connection string.",
    );
  }

  const isDirectTlsHost = parsed.hostname.endsWith(".neon.tech");
  if (
    !isDirectTlsHost &&
    (options.viaHyperdrive || isHyperdriveSocketHost(parsed.hostname))
  ) {
    parsed.searchParams.delete("sslmode");
    parsed.searchParams.delete("channel_binding");
    return {
      connectionString: parsed.toString(),
      ssl: false,
      connectionTimeoutMillis: 15_000,
      query_timeout: 20_000,
            application_name: "learn-mcp-step-18",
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
            application_name: "learn-mcp-step-18",
  };
}

/**
 * Derives a `stockroom_app` least-privilege connection string from an owner URL
 * without logging or exposing credentials.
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
  parsed.searchParams.delete("channel_binding");
  if (!isLoopbackPgHost(parsed.hostname) && !parsed.searchParams.has("sslmode")) {
    parsed.searchParams.set("sslmode", "require");
  }
  return parsed.toString();
}

/**
 * Opens a short-lived `pg.Client` (backed by Hyperdrive in the Worker), runs `fn`,
 * and always closes the client cleanly in `finally`.
 */
export async function withPgClient<T>(
  connectionString: string | undefined,
  fn: (client: Client) => Promise<T>,
  options: { viaHyperdrive?: boolean } = {},
): Promise<T> {
  const config = buildPgClientConfig(connectionString, options);
  const client = new Client(config);
  let closing = false;

  client.on("error", (err) => {
    if (closing && err.message.includes("socket has been closed")) {
      return;
    }
    console.error("[postgres-client] Unexpected connection error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

export interface TenantTransactionContext {
  connectionString: string | undefined;
  orgId: string;
  viaHyperdrive?: boolean;
}

/**
 * Runs `fn` inside a single PostgreSQL transaction scoped to `ctx.orgId` via
 * `set_config('app.tenant_id', $1, true)` (Book Lessons 19.8 & 19.9).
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

  return withPgClient(
    ctx.connectionString,
    async (client) => {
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
    },
    { viaHyperdrive: ctx.viaHyperdrive === true },
  );
}

