import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { forTenant, isPlaceholderPostgresUrl } from "../src/db/client.ts";
import { createTestEmbedder, toPgVector } from "../src/embeddings.ts";
import { DEMO_SHARED_ORG_ID } from "../src/policy-data.ts";

function loadDevVarsIfNeeded(stepDir: string): void {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return;
  }
  const raw = fs.readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const useProd = process.argv.includes("--prod");
  const sharedUrl = (
    useProd ? process.env.PROD_DATABASE_URL : process.env.DATABASE_URL
  )?.trim();

  if (!sharedUrl || isPlaceholderPostgresUrl(sharedUrl)) {
    throw new Error(
      `${useProd ? "PROD_DATABASE_URL" : "DATABASE_URL"} is missing or holds a placeholder in \`.dev.vars\`.`,
    );
  }

  const [queryVec] = await createTestEmbedder().embed([
    "Can I give a discount to a new customer?",
  ]);
  const vecLiteral = toPgVector(queryVec!);

  await forTenant(
    { connectionString: sharedUrl, orgId: DEMO_SHARED_ORG_ID },
    async (client) => {
      const countRes = await client.query<{ cnt: string }>(
        `SELECT count(*) AS cnt FROM public.policy_passages WHERE org_id = $1`,
        [DEMO_SHARED_ORG_ID],
      );
      console.log(
        `Passages for ${DEMO_SHARED_ORG_ID}: ${countRes.rows[0]?.cnt ?? "0"}`,
      );

      console.log("\n--- EXPLAIN (ANALYZE, BUFFERS) with default planner ---");
      const defaultPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (ANALYZE, BUFFERS)
         SELECT document_id, line, 1 - (embedding <=> $2::vector) AS similarity
         FROM public.policy_passages
         WHERE org_id = $1
         ORDER BY embedding <=> $2::vector
         LIMIT 3`,
        [DEMO_SHARED_ORG_ID, vecLiteral],
      );
      for (const row of defaultPlan.rows) {
        console.log(row["QUERY PLAN"]);
      }

      console.log(
        "\n--- EXPLAIN (ANALYZE, BUFFERS) with enable_seqscan = off (verifies HNSW index) ---",
      );
      await client.query("SET LOCAL enable_seqscan = off");
      const idxPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (ANALYZE, BUFFERS)
         SELECT document_id, line, 1 - (embedding <=> $2::vector) AS similarity
         FROM public.policy_passages
         WHERE org_id = $1
         ORDER BY embedding <=> $2::vector
         LIMIT 3`,
        [DEMO_SHARED_ORG_ID, vecLiteral],
      );
      for (const row of idxPlan.rows) {
        console.log(row["QUERY PLAN"]);
      }
    },
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Explain failed: ${message}`);
  process.exitCode = 1;
});
