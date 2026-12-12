import { readD1Migrations, cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url)));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        remoteBindings: false,
        miniflare: {
          // The test plugin's bundled workerd predates this project's deployment date.
          compatibilityDate: "2026-12-06",
          hyperdrives: {
            HYPERDRIVE: process.env.INVENTORY_TEST_APP_DATABASE_URL ?? "postgresql://inventory_app:placeholder@127.0.0.1:5432/inventory",
          },
          bindings: {
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "vitest-only-better-auth-secret-32-chars-minimum",
            SECURITY_HMAC_SECRET: "vitest-only-security-hmac-secret-32-chars",
            TEST_MIGRATIONS: migrations,
            TEST_OWNER_DATABASE_URL: process.env.INVENTORY_TEST_OWNER_DATABASE_URL ?? "",
            TEST_APP_DATABASE_URL: process.env.INVENTORY_TEST_APP_DATABASE_URL ?? "",
          },
        },
      }),
    ],
    test: { testTimeout: 30_000 },
  };
});
