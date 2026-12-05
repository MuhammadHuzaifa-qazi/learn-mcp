import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { buildConnectorConnectionString } from "./src/db/client.ts";

export type NeonMigrationFile = {
  filename: string;
  sql: string;
};

function readLocalDevVars(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const vars: Record<string, string> = {};
  const raw = fs.readFileSync(filePath, "utf8");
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
    vars[key] = value;
  }
  return vars;
}

function readNeonMigrations(dirPath: string): NeonMigrationFile[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  return fs
    .readdirSync(dirPath)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({
      filename,
      sql: fs.readFileSync(path.join(dirPath, filename), "utf8"),
    }));
}

function isRealPostgresUrl(raw: string): boolean {
  return (
    Boolean(raw) &&
    !raw.includes("ep-example-123456.ap-southeast-1.aws.neon.tech") &&
    !raw.includes("replace-with-password")
  );
}

// Runs the tests inside the real Workers runtime (`workerd`), preloads D1 auth
// migrations and numbered Neon SQL migrations, and connects Worker tool calls as
// the least-privilege `stockroom_app` (`NOBYPASSRLS`) role while keeping the
// owner `DATABASE_URL` available for test setup and RLS bug-planting checks.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );
  const neonMigrations = readNeonMigrations(
    path.join(import.meta.dirname, "db", "migrations"),
  );
  const devVars = readLocalDevVars(path.join(import.meta.dirname, ".dev.vars"));

  const databaseUrl =
    process.env.TEST_DATABASE_URL?.trim() ||
    devVars.TEST_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    devVars.DATABASE_URL?.trim() ||
    "";

  const rawConnectorPwd =
    process.env.CONNECTOR_PASSWORD?.trim() ||
    devVars.CONNECTOR_PASSWORD?.trim() ||
    "";
  const connectorPassword =
    rawConnectorPwd &&
    rawConnectorPwd !== "replace-with-at-least-24-random-characters"
      ? rawConnectorPwd
      : "vitest_stockroom_app_pwd_2026_safe";

  const appDatabaseUrl = isRealPostgresUrl(databaseUrl)
    ? buildConnectorConnectionString(databaseUrl, connectorPassword)
    : "";

  // Ensure Miniflare's local Hyperdrive proxy points at `stockroom_app` on the
  // dev/test branch whenever a `"hyperdrive"` binding is configured in wrangler.jsonc.
  if (appDatabaseUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
      appDatabaseUrl;
  } else if (
    !process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
  ) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
      "postgresql://stockroom_app:placeholder@127.0.0.1:5432/neondb";
  }

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          ...(appDatabaseUrl
            ? { hyperdrives: { HYPERDRIVE: appDatabaseUrl } }
            : {}),
          bindings: {
            BETTER_AUTH_SECRET: "vitest-only-better-auth-secret-32-chars-minimum",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: databaseUrl,
            APP_DATABASE_URL: appDatabaseUrl,
            TEST_CONNECTOR_PASSWORD: connectorPassword,
            TEST_MIGRATIONS: migrations,
            TEST_NEON_MIGRATIONS: neonMigrations,
          },
        },
      }),
    ],
    test: {
      testTimeout: 90_000,
      hookTimeout: 60_000,
    },
  };
});
