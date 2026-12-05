import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { withPgClient } from "../src/db/client.ts";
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

function parseOrgArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--org" && argv[i + 1]) {
      return argv[i + 1]!.trim();
    }
    if (arg?.startsWith("--org=")) {
      return arg.slice("--org=".length).trim();
    }
  }
  return process.env.SEED_ORG_ID?.trim() ?? "";
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const targetOrgId = parseOrgArg(argv);
  if (!targetOrgId) {
    console.error(
      [
        "Usage: npm run db:seed -- --org <your_org_id> [--prod]",
        "",
        "Tip: After signing in through Claude or ChatGPT, call `list_company_members` (or",
        "run `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command \"SELECT id, name FROM organization\"`)",
        "to see your company's `org_id`, then run this command to copy the sample Stockroom",
        "sales dataset into your company under forced Row-Level Security.",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  const connectionString = useProd
    ? process.env.PROD_DATABASE_URL
    : process.env.DATABASE_URL;
  if (useProd && !connectionString?.trim()) {
    throw new Error(
      "PROD_DATABASE_URL is not set in environment or `.dev.vars` for `--prod` seeding.",
    );
  }

  const seeded = await withPgClient(connectionString, async (client) => {
    return seedCompanyFromDemo(client, targetOrgId);
  });

  console.log(`Seeded company "${seeded.orgId}" from canonical demo dataset:`);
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
