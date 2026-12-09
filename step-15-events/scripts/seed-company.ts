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

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const tierArg =
    parseFlagValue(argv, "--tier") ||
    (argv.includes("--enterprise") ? "enterprise" : "shared");
  const isEnterprise = tierArg === "enterprise";
  const targetOrgId =
    parseFlagValue(argv, "--org") || (process.env.SEED_ORG_ID?.trim() ?? "");

  if (!targetOrgId) {
    console.error(
      [
        "Usage: npm run db:seed -- --org <your_org_id> [--tier shared|enterprise] [--prod]",
        "",
        "Seeds the canonical Stockroom sales dataset into the shared Neon database (`neondb`)",
        "or the dedicated enterprise Neon database (`stockroom_enterprise`) under forced RLS.",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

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

  const connectionString = isEnterprise ? enterpriseUrl : sharedUrl;

  const seeded = await withPgClient(connectionString, async (client) => {
    return seedCompanyFromDemo(client, targetOrgId, {
      currency: isEnterprise ? "USD" : "PKR",
      fiscalYearStart: isEnterprise ? "January" : "July",
      salesThreshold: isEnterprise ? 250_000 : 100_000,
    });
  });

  console.log(
    `Seeded ${isEnterprise ? "enterprise" : "shared"} company "${seeded.orgId}" in database "${seeded.databaseName}":`,
  );
  console.log(`  staging.flat_sales : ${seeded.flatSalesRows} rows`);
  console.log(`  public.categories  : ${seeded.categories} rows`);
  console.log(`  public.customers   : ${seeded.customers} rows`);
  console.log(`  public.products    : ${seeded.products} rows`);
  console.log(`  public.orders      : ${seeded.orders} rows`);
  console.log(`  public.order_items : ${seeded.orderItems} rows`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Seed failed: ${message}`);
  process.exitCode = 1;
});
