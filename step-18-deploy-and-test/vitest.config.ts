import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import {
  buildConnectorConnectionString,
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
  isPlaceholderPostgresUrl,
} from "./src/db/client.ts";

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

export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );
  const neonMigrations = readNeonMigrations(
    path.join(import.meta.dirname, "db", "migrations"),
  );
  const devVars = readLocalDevVars(path.join(import.meta.dirname, ".dev.vars"));

  const sharedOwnerUrl =
    process.env.TEST_DATABASE_URL?.trim() ||
    devVars.TEST_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    devVars.DATABASE_URL?.trim() ||
    "";

  const rawEnterpriseOwnerUrl =
    process.env.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
    devVars.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
    process.env.ENTERPRISE_DATABASE_URL?.trim() ||
    devVars.ENTERPRISE_DATABASE_URL?.trim() ||
    "";

  const enterpriseOwnerUrl =
    rawEnterpriseOwnerUrl && !isPlaceholderPostgresUrl(rawEnterpriseOwnerUrl)
      ? rawEnterpriseOwnerUrl
      : !isPlaceholderPostgresUrl(sharedOwnerUrl)
        ? deriveDedicatedDatabaseUrl(
            sharedOwnerUrl,
            DEDICATED_ENTERPRISE_DB_NAME,
          )
        : "";

  const rawConnectorPwd =
    process.env.CONNECTOR_PASSWORD?.trim() ||
    devVars.CONNECTOR_PASSWORD?.trim() ||
    "";
  const connectorPassword =
    rawConnectorPwd &&
    rawConnectorPwd !== "replace-with-at-least-24-random-characters"
      ? rawConnectorPwd
      : "vitest_stockroom_app_pwd_2026_safe";

  const appSharedUrl = !isPlaceholderPostgresUrl(sharedOwnerUrl)
    ? buildConnectorConnectionString(sharedOwnerUrl, connectorPassword)
    : "";
  const appEnterpriseUrl = !isPlaceholderPostgresUrl(enterpriseOwnerUrl)
    ? buildConnectorConnectionString(enterpriseOwnerUrl, connectorPassword)
    : "";

  if (appSharedUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
      appSharedUrl;
  } else if (
    !process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
  ) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
      "postgresql://stockroom_app:placeholder@127.0.0.1:5432/neondb";
  }

  if (appEnterpriseUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
      appEnterpriseUrl;
  } else if (
    !process.env
      .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE
  ) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
      "postgresql://stockroom_app:placeholder@127.0.0.1:5432/stockroom_enterprise";
  }

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          ...(appSharedUrl && appEnterpriseUrl
            ? {
                hyperdrives: {
                  HYPERDRIVE: appSharedUrl,
                  HYPERDRIVE_ENTERPRISE: appEnterpriseUrl,
                },
              }
            : {}),
          bindings: {
            BETTER_AUTH_SECRET: "vitest-only-better-auth-secret-32-chars-minimum",
            BETTER_AUTH_URL: "http://localhost",
            EMBEDDER_MODE: "test",
            DATABASE_URL: sharedOwnerUrl,
            ENTERPRISE_DATABASE_URL: enterpriseOwnerUrl,
            APP_DATABASE_URL: appSharedUrl,
            APP_ENTERPRISE_DATABASE_URL: appEnterpriseUrl,
            TEST_CONNECTOR_PASSWORD: connectorPassword,
            TEST_MIGRATIONS: migrations,
            TEST_NEON_MIGRATIONS: neonMigrations,
          },
        },
      }),
    ],
    test: {
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 90_000,
    },
  };
});
