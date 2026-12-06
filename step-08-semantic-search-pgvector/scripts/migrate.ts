import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  buildConnectorConnectionString,
  CONNECTOR_ROLE_NAME,
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
  isPlaceholderPostgresUrl,
} from "../src/db/client.ts";
import {
  ensureDatabaseExists,
  migrateAllTenantDatabases,
  type SqlMigrationInput,
  type TenantDatabaseTarget,
} from "../src/db/migrate.ts";

const PLACEHOLDER_CONNECTOR_PASSWORD =
  "replace-with-at-least-24-random-characters";

function loadDevVarsIfNeeded(stepDir: string): void {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return;
  }
  const raw = fs.readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function upsertDevVarKey(
  lines: string[],
  key: string,
  value: string,
): string[] {
  let replaced = false;
  const next = lines.map((line) => {
    if (line.trim().startsWith(`${key}=`)) {
      replaced = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!replaced) {
    next.push(`${key}=${value}`);
  }
  return next;
}

/**
 * Updates local Hyperdrive connection strings for **both** `HYPERDRIVE` (shared)
 * and `HYPERDRIVE_ENTERPRISE` (dedicated) inside git-ignored `.dev.vars` so
 * `npm run dev` reaches `step-08-dev` as `stockroom_app` (`NOBYPASSRLS`).
 */
function syncLocalHyperdriveDevVars(
  stepDir: string,
  sharedOwnerUrl: string,
  enterpriseOwnerUrl: string,
  connectorPassword: string,
): boolean {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return false;
  }
  const sharedConnectorUrl = buildConnectorConnectionString(
    sharedOwnerUrl,
    connectorPassword,
  );
  const enterpriseConnectorUrl = buildConnectorConnectionString(
    enterpriseOwnerUrl,
    connectorPassword,
  );

  const raw = fs.readFileSync(devVarsPath, "utf8");
  let lines = raw.split(/\r?\n/);
  lines = upsertDevVarKey(
    lines,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
    sharedConnectorUrl,
  );
  lines = upsertDevVarKey(
    lines,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
    enterpriseConnectorUrl,
  );
  fs.writeFileSync(devVarsPath, lines.join("\n"), "utf8");
  return true;
}

function readMigrationsFromDisk(migrationsDir: string): SqlMigrationInput[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No .sql files found in ${migrationsDir}`);
  }

  return files.map((filename) => ({
    filename,
    sql: fs.readFileSync(path.join(migrationsDir, filename), "utf8"),
  }));
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const migrationsDir = path.join(stepDir, "db", "migrations");
  const migrations = readMigrationsFromDisk(migrationsDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const sharedOnly = argv.includes("--shared-only");

  const sharedOwnerUrl = (
    useProd ? process.env.PROD_DATABASE_URL : process.env.DATABASE_URL
  )?.trim();

  if (!sharedOwnerUrl || isPlaceholderPostgresUrl(sharedOwnerUrl)) {
    throw new Error(
      `${useProd ? "PROD_DATABASE_URL" : "DATABASE_URL"} is missing or still holds the placeholder in \`.dev.vars\`.`,
    );
  }

  const connectorPassword = process.env.CONNECTOR_PASSWORD?.trim() ?? "";
  if (
    !connectorPassword ||
    connectorPassword === PLACEHOLDER_CONNECTOR_PASSWORD
  ) {
    throw new Error(
      "CONNECTOR_PASSWORD is missing or still set to the placeholder in `.dev.vars`. Set a strong random string (24+ chars) so `stockroom_app` can be configured.",
    );
  }

  const rawEnterpriseUrl = (
    useProd
      ? process.env.PROD_ENTERPRISE_DATABASE_URL
      : process.env.ENTERPRISE_DATABASE_URL
  )?.trim();

  const enterpriseOwnerUrl =
    rawEnterpriseUrl && !isPlaceholderPostgresUrl(rawEnterpriseUrl)
      ? rawEnterpriseUrl
      : deriveDedicatedDatabaseUrl(sharedOwnerUrl, DEDICATED_ENTERPRISE_DB_NAME);

  const targets: TenantDatabaseTarget[] = [
    {
      label: "shared-tier database",
      binding: "HYPERDRIVE",
      ownerConnectionString: sharedOwnerUrl,
    },
  ];

  if (!sharedOnly) {
    // If the dedicated database lives on the same Neon branch, ensure it exists first.
    const sharedHost = new URL(sharedOwnerUrl).hostname;
    const entParsed = new URL(enterpriseOwnerUrl);
    const entDbName = entParsed.pathname.replace(/^\/+/, "");
    if (entParsed.hostname === sharedHost && entDbName) {
      const ensured = await ensureDatabaseExists(sharedOwnerUrl, entDbName);
      if (ensured.created) {
        console.log(
          `Created dedicated enterprise PostgreSQL database "${ensured.databaseName}" (${useProd ? "production" : "dev"} branch).`,
        );
      }
    }

    targets.push({
      label: "enterprise-tier dedicated database",
      binding: "HYPERDRIVE_ENTERPRISE",
      ownerConnectionString: enterpriseOwnerUrl,
    });
  }

  const summaries = await migrateAllTenantDatabases(
    targets,
    migrations,
    connectorPassword,
  );

  if (!useProd) {
    syncLocalHyperdriveDevVars(
      stepDir,
      sharedOwnerUrl,
      enterpriseOwnerUrl,
      connectorPassword,
    );
  }

  console.log(
    `Multi-tenant Neon PostgreSQL migration summary (${useProd ? "production" : "dev"}, ${summaries.length} database${summaries.length === 1 ? "" : "s"}):`,
  );
  for (const item of summaries) {
    console.log(
      `  [${item.binding} -> ${item.databaseName}] (${item.label}): applied=${item.applied.length} (${item.applied.join(", ") || "none"}), up-to-date=${item.skipped.length}`,
    );
  }
  console.log(
    `  Connector role "${CONNECTOR_ROLE_NAME}" configured with NOBYPASSRLS across all migrated tenant databases${!useProd ? " (local Hyperdrive env vars synced in .dev.vars)" : ""}.`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Migration failed: ${message}`);
  process.exitCode = 1;
});
