import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
  forTenant,
  isPlaceholderPostgresUrl,
} from "../src/db/client.ts";
import {
  createTestEmbedder,
  createWorkersAiRestEmbedder,
  type Embedder,
} from "../src/embeddings.ts";
import {
  COMPANY_POLICIES,
  DEMO_ENTERPRISE_ORG_ID,
  PRODUCT_DESCRIPTIONS,
} from "../src/policy-data.ts";
import {
  replacePolicyDocument,
  setProductDescriptionEmbedding,
} from "../src/policy-search.ts";
import { splitPolicyDocument } from "../src/policy-text.ts";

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

function resolveEmbedder(useTestEmbedder: boolean): Embedder {
  if (useTestEmbedder || process.env.EMBEDDER_MODE === "test") {
    return createTestEmbedder();
  }
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID?.trim() ?? "";
  const apiToken = process.env.WORKERS_AI_API_TOKEN?.trim() ?? "";
  if (
    !accountId ||
    !apiToken ||
    accountId.startsWith("replace-with-") ||
    apiToken.startsWith("replace-with-")
  ) {
    throw new Error(
      "WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN are required in `.dev.vars` to embed with @cf/baai/bge-m3 " +
        "(kept separate from CLOUDFLARE_API_TOKEN so Wrangler does not pick it up for deploys). " +
        "Pass `--test-embedder` only for offline testing.",
    );
  }
  return createWorkersAiRestEmbedder({ accountId, apiToken });
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const useTestEmbedder = argv.includes("--test-embedder");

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

  const embedder = resolveEmbedder(useTestEmbedder);
  console.log(
    `Embedding policies and product descriptions using "${embedder.name}" (${useProd ? "production" : "dev"})...`,
  );

  // Embed product descriptions once (same catalog sentences, stored per company).
  const productEntries = Object.entries(PRODUCT_DESCRIPTIONS);
  const productVectors = await embedder.embed(
    productEntries.map(([, description]) => description),
  );

  for (const company of COMPANY_POLICIES) {
    const connectionString =
      company.orgId === DEMO_ENTERPRISE_ORG_ID ? enterpriseUrl : sharedUrl;

    let totalPassages = 0;
    for (const doc of company.documents) {
      const rules = splitPolicyDocument(doc.content);
      const vectors = await embedder.embed(rules.map((r) => r.content));
      const stored = await forTenant(
        { connectionString, orgId: company.orgId },
        (client) =>
          replacePolicyDocument(client, company.orgId, "system_embed", {
            documentId: doc.documentId,
            title: doc.title,
            rules,
            vectors,
          }),
      );
      totalPassages += stored.passagesStored;
    }

    let updatedProducts = 0;
    await forTenant({ connectionString, orgId: company.orgId }, async (client) => {
      for (let i = 0; i < productEntries.length; i += 1) {
        const [sku, description] = productEntries[i]!;
        const updated = await setProductDescriptionEmbedding(
          client,
          company.orgId,
          sku,
          description,
          productVectors[i]!,
        );
        if (updated) {
          updatedProducts += 1;
        }
      }
    });

    console.log(
      `  [${company.label} (${company.orgId})]: ${company.documents.length} policy docs (${totalPassages} passages), ${updatedProducts} product descriptions embedded.`,
    );
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Embed script failed: ${message}`);
  process.exitCode = 1;
});
