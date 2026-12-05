import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  buildConnectorConnectionString,
  CONNECTOR_ROLE_NAME,
  withPgClient,
} from "../src/db/client.ts";
import {
  applySqlMigrations,
  configureConnectorRolePassword,
  type SqlMigrationInput,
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

/**
 * Updates `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` inside
 * git-ignored `.dev.vars` so `npm run dev` reaches `step-06-dev` as `stockroom_app`
 * through the local Hyperdrive binding without exposing credentials in logs or git.
 */
function syncLocalHyperdriveDevVar(
  stepDir: string,
  devOwnerUrl: string,
  connectorPassword: string,
): boolean {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return false;
  }
  const connectorUrl = buildConnectorConnectionString(
    devOwnerUrl,
    connectorPassword,
  );
  const key = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
  const raw = fs.readFileSync(devVarsPath, "utf8");
  const lines = raw.split(/\r?\n/);
  let replaced = false;
  const updatedLines = lines.map((line) => {
    if (line.trim().startsWith(`${key}=`)) {
      replaced = true;
      return `${key}=${connectorUrl}`;
    }
    return line;
  });
  if (!replaced) {
    updatedLines.push(`${key}=${connectorUrl}`);
  }
  fs.writeFileSync(devVarsPath, updatedLines.join("\n"), "utf8");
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

  const useProd = process.argv.slice(2).includes("--prod");
  const connectionString = useProd
    ? process.env.PROD_DATABASE_URL
    : process.env.DATABASE_URL;
  if (useProd && !connectionString?.trim()) {
    throw new Error(
      "PROD_DATABASE_URL is not set in environment or `.dev.vars` for `--prod` migration.",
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

  const result = await withPgClient(connectionString, async (client) => {
    const migrationSummary = await applySqlMigrations(client, migrations);
    await configureConnectorRolePassword(client, connectorPassword);
    return migrationSummary;
  });

  if (!useProd && connectionString) {
    syncLocalHyperdriveDevVar(stepDir, connectionString, connectorPassword);
  }

  console.log(
    `Neon PostgreSQL migration summary (${useProd ? "production branch" : "dev branch"}):`,
  );
  console.log(
    `  Applied (${result.applied.length}): ${result.applied.length > 0 ? result.applied.join(", ") : "none"}`,
  );
  console.log(
    `  Already up-to-date (${result.skipped.length}): ${result.skipped.length > 0 ? result.skipped.join(", ") : "none"}`,
  );
  console.log(
    `  Connector role "${CONNECTOR_ROLE_NAME}" configured with NOBYPASSRLS${!useProd ? " (local Hyperdrive env synced in .dev.vars)" : ""}.`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Migration failed: ${message}`);
  process.exitCode = 1;
});
