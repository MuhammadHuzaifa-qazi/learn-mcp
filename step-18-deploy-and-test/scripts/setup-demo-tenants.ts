import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
  isPlaceholderPostgresUrl,
  withPgClient,
} from "../src/db/client.ts";
import { seedCompanyFromDemo } from "../src/db/migrate.ts";
import { createOrder } from "../src/production-tools.ts";

const D1_DB_NAME = "learn-mcp-step-18-auth";
const SHARED_ORG_ID = "org_karachi_dist_shared";
const ENTERPRISE_ORG_ID = "org_indus_retail_ent";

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

function parseFlagValue(argv: string[], flag: string): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag && argv[i + 1]) {
      return argv[i + 1]!.trim();
    }
    if (arg?.startsWith(`${flag}=`)) {
      return arg.slice(`${flag}=`.length).trim();
    }
  }
  return "";
}

function resolveWranglerBin(stepDir: string): {
  cmd: string;
  prefixArgs: string[];
} {
  const cliJs = path.join(
    stepDir,
    "node_modules",
    "wrangler",
    "bin",
    "wrangler.js",
  );
  if (fs.existsSync(cliJs)) {
    return { cmd: process.execPath, prefixArgs: [cliJs] };
  }
  return { cmd: "npx", prefixArgs: ["wrangler"] };
}

function runD1Sql(stepDir: string, remote: boolean, sql: string): string {
  const { cmd, prefixArgs } = resolveWranglerBin(stepDir);
  return execFileSync(
    cmd,
    [
      ...prefixArgs,
      "d1",
      "execute",
      D1_DB_NAME,
      remote ? "--remote" : "--local",
      "--json",
      "--command",
      sql,
    ],
    {
      cwd: stepDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function sqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

/**
 * Provisions two distinct demo companies in D1 + Neon for live testing in Claude & ChatGPT:
 *   1. `Karachi Wholesale Distributors` (`shared` tier -> `HYPERDRIVE` -> `neondb`), plus marker order `ORD-KARACHI-701`
 *   2. `Indus Hypermarket Enterprise` (`enterprise` tier -> `HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`), plus marker order `ORD-INDUS-909`
 *
 * Optional flags:
 *   --admin-email <email>  Adds that existing user to BOTH companies (`admin` in Karachi, `admin` in Indus) & marks emailVerified=1
 *   --member-email <email> Adds that existing user as `member` in Indus Hypermarket Enterprise & marks emailVerified=1
 *   --prod                 Applies to remote D1 and production Neon databases
 */
async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const adminEmail = parseFlagValue(argv, "--admin-email").toLowerCase();
  const memberEmail = parseFlagValue(argv, "--member-email").toLowerCase();

  const sharedUrl = (
    useProd ? process.env.PROD_DATABASE_URL : process.env.DATABASE_URL
  )?.trim();
  if (!sharedUrl || isPlaceholderPostgresUrl(sharedUrl)) {
    throw new Error(
      `${useProd ? "PROD_DATABASE_URL" : "DATABASE_URL"} is missing or holds a placeholder in \`.dev.vars\`.`,
    );
  }

  const rawEnterpriseUrl = (
    useProd
      ? process.env.PROD_ENTERPRISE_DATABASE_URL
      : process.env.ENTERPRISE_DATABASE_URL
  )?.trim();
  const enterpriseUrl =
    rawEnterpriseUrl && !isPlaceholderPostgresUrl(rawEnterpriseUrl)
      ? rawEnterpriseUrl
      : deriveDedicatedDatabaseUrl(sharedUrl, DEDICATED_ENTERPRISE_DB_NAME);

  const nowIso = new Date().toISOString();

  // 1. Register both organizations and their `tenants` routing rows in D1.
  const orgSetupSql = [
    `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (${sqlLiteral(SHARED_ORG_ID)}, 'Karachi Wholesale Distributors', 'karachi-wholesale', ${sqlLiteral(nowIso)}) ON CONFLICT ("id") DO UPDATE SET "name" = excluded."name";`,
    `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at") VALUES (${sqlLiteral(SHARED_ORG_ID)}, 'shared', 'HYPERDRIVE', 'active', ${sqlLiteral(nowIso)}, ${sqlLiteral(nowIso)}) ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'shared', "database_binding" = 'HYPERDRIVE', "status" = 'active', "updated_at" = excluded."updated_at";`,
    `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (${sqlLiteral(ENTERPRISE_ORG_ID)}, 'Indus Hypermarket Enterprise', 'indus-hypermarket', ${sqlLiteral(nowIso)}) ON CONFLICT ("id") DO UPDATE SET "name" = excluded."name";`,
    `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at") VALUES (${sqlLiteral(ENTERPRISE_ORG_ID)}, 'enterprise', 'HYPERDRIVE_ENTERPRISE', 'active', ${sqlLiteral(nowIso)}, ${sqlLiteral(nowIso)}) ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'enterprise', "database_binding" = 'HYPERDRIVE_ENTERPRISE', "status" = 'active', "updated_at" = excluded."updated_at";`,
  ].join(" ");
  runD1Sql(stepDir, useProd, orgSetupSql);

  if (adminEmail) {
    const attachAdminSql = [
      `UPDATE "user" SET "emailVerified" = 1 WHERE lower("email") = ${sqlLiteral(adminEmail)};`,
      `DELETE FROM "member" WHERE "organizationId" IN (${sqlLiteral(SHARED_ORG_ID)}, ${sqlLiteral(ENTERPRISE_ORG_ID)}) AND "userId" IN (SELECT "id" FROM "user" WHERE lower("email") = ${sqlLiteral(adminEmail)});`,
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT 'mem_kd_' || substr("id", -10), ${sqlLiteral(SHARED_ORG_ID)}, "id", 'admin', ${sqlLiteral(nowIso)} FROM "user" WHERE lower("email") = ${sqlLiteral(adminEmail)};`,
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT 'mem_ie_' || substr("id", -10), ${sqlLiteral(ENTERPRISE_ORG_ID)}, "id", 'admin', ${sqlLiteral(nowIso)} FROM "user" WHERE lower("email") = ${sqlLiteral(adminEmail)};`,
    ].join(" ");
    runD1Sql(stepDir, useProd, attachAdminSql);
    console.log(
      `Linked "${adminEmail}" (emailVerified=1) as admin in BOTH "${SHARED_ORG_ID}" (shared) and "${ENTERPRISE_ORG_ID}" (enterprise).`,
    );
  }

  if (memberEmail) {
    const attachMemberSql = [
      `UPDATE "user" SET "emailVerified" = 1 WHERE lower("email") = ${sqlLiteral(memberEmail)};`,
      `DELETE FROM "member" WHERE "organizationId" = ${sqlLiteral(ENTERPRISE_ORG_ID)} AND "userId" IN (SELECT "id" FROM "user" WHERE lower("email") = ${sqlLiteral(memberEmail)});`,
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT 'mem_iem_' || substr("id", -10), ${sqlLiteral(ENTERPRISE_ORG_ID)}, "id", 'member', ${sqlLiteral(nowIso)} FROM "user" WHERE lower("email") = ${sqlLiteral(memberEmail)};`,
    ].join(" ");
    runD1Sql(stepDir, useProd, attachMemberSql);
    console.log(
      `Linked "${memberEmail}" (emailVerified=1) as member in "${ENTERPRISE_ORG_ID}" (enterprise).`,
    );
  }

  // 2. Seed shared company in `neondb` + distinct marker order `ORD-KARACHI-701` + Karachi playbook.
  await withPgClient(sharedUrl, async (client) => {
    await seedCompanyFromDemo(client, SHARED_ORG_ID, {
      currency: "PKR",
      fiscalYearStart: "July",
      salesThreshold: 100_000,
      salesTargets:
        "PKR 1,800,000 monthly Sindh distributor target with at least 25% edible-oil and basmati rice volume.",
      productTerms:
        "Net-15 PKR bank transfer; minimum 5 cartons per wholesale order; prices locked at order creation.",
      signOffSteps:
        "Orders >= PKR 100,000 require Karachi Regional Sales Director sign-off and credit ledger check before dispatch.",
    });
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        SHARED_ORG_ID,
      ]);
      await client.query(
        `UPDATE public.company_settings
         SET
           sales_targets = $2,
           product_terms = $3,
           sign_off_steps = $4,
           updated_at = now()
         WHERE org_id = $1`,
        [
          SHARED_ORG_ID,
          "PKR 1,800,000 monthly Sindh distributor target with at least 25% edible-oil and basmati rice volume.",
          "Net-15 PKR bank transfer; minimum 5 cartons per wholesale order; prices locked at order creation.",
          "Orders >= PKR 100,000 require Karachi Regional Sales Director sign-off and credit ledger check before dispatch.",
        ],
      );
      const exists = await client.query(
        "SELECT 1 FROM public.orders WHERE org_id = $1 AND order_id = 'ORD-KARACHI-701' LIMIT 1",
        [SHARED_ORG_ID],
      );
      if (exists.rows.length === 0) {
        await createOrder(client, SHARED_ORG_ID, "system_seed", {
          customerId: "CUST-01",
          orderId: "ORD-KARACHI-701",
          orderDate: "2026-12-01",
          status: "paid",
          items: [{ productId: "SKU-OIL-5L", quantity: 4 }],
        });
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });

  // 3. Seed enterprise company in `stockroom_enterprise` + distinct marker order `ORD-INDUS-909` + Indus playbook.
  await withPgClient(enterpriseUrl, async (client) => {
    await seedCompanyFromDemo(client, ENTERPRISE_ORG_ID, {
      currency: "USD",
      fiscalYearStart: "January",
      salesThreshold: 250_000,
      salesTargets:
        "USD 45,000 monthly enterprise hypermarket replenishment target across flagship retail outlets.",
      productTerms:
        "Net-30 USD enterprise corporate invoice; FOB central port warehouse; SLA credit on >48h delivery delay.",
      signOffSteps:
        "Orders >= USD 250,000 require dual sign-off from VP Merchandising and Enterprise Finance Controller.",
    });
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        ENTERPRISE_ORG_ID,
      ]);
      await client.query(
        `UPDATE public.company_settings
         SET
           sales_targets = $2,
           product_terms = $3,
           sign_off_steps = $4,
           updated_at = now()
         WHERE org_id = $1`,
        [
          ENTERPRISE_ORG_ID,
          "USD 45,000 monthly enterprise hypermarket replenishment target across flagship retail outlets.",
          "Net-30 USD enterprise corporate invoice; FOB central port warehouse; SLA credit on >48h delivery delay.",
          "Orders >= USD 250,000 require dual sign-off from VP Merchandising and Enterprise Finance Controller.",
        ],
      );
      const exists = await client.query(
        "SELECT 1 FROM public.orders WHERE org_id = $1 AND order_id = 'ORD-INDUS-909' LIMIT 1",
        [ENTERPRISE_ORG_ID],
      );
      if (exists.rows.length === 0) {
        await createOrder(client, ENTERPRISE_ORG_ID, "system_seed", {
          customerId: "CUST-02",
          orderId: "ORD-INDUS-909",
          orderDate: "2026-12-02",
          status: "shipped",
          items: [{ productId: "SKU-RICE-25KG", quantity: 6 }],
        });
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });

  console.log(
    `Provisioned demo tenants (${useProd ? "production" : "local dev"}):`,
  );
  console.log(
    `  1. Karachi Wholesale Distributors [${SHARED_ORG_ID}] -> shared tier (neondb), marker order ORD-KARACHI-701`,
  );
  console.log(
    `  2. Indus Hypermarket Enterprise   [${ENTERPRISE_ORG_ID}] -> enterprise tier (${DEDICATED_ENTERPRISE_DB_NAME}), marker order ORD-INDUS-909`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Demo tenant setup failed: ${message}`);
  process.exitCode = 1;
});

