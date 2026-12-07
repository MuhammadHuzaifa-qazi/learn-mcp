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
  cosineSimilarity,
  createTestEmbedder,
  createWorkersAiRestEmbedder,
  resolveThreshold,
  type Embedder,
} from "../src/embeddings.ts";
import {
  COMPANY_POLICIES,
  DEMO_ENTERPRISE_ORG_ID,
} from "../src/policy-data.ts";
import {
  findProductsByMeaning,
  searchPolicyPassages,
  type PolicySearchOutcome,
} from "../src/policy-search.ts";
import { splitPolicyDocument } from "../src/policy-text.ts";

interface PolicyEvalCase {
  id: string;
  orgId: string;
  question: string;
  abstain: boolean;
  expectedDocumentId?: string;
  expectedLine?: number;
}

interface ProductCodeCase {
  id: string;
  orgId: string;
  query: string;
  expectedSku: string;
}

interface RetrievalEvalSuite {
  policyQuestions: PolicyEvalCase[];
  productCodeQuestions: ProductCodeCase[];
}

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

async function runOfflineSearch(
  embedder: Embedder,
  orgId: string,
  queryVector: number[],
  threshold: number,
): Promise<PolicySearchOutcome> {
  const company = COMPANY_POLICIES.find((c) => c.orgId === orgId);
  if (!company) {
    throw new Error(`Unknown orgId in evals/retrieval.json: ${orgId}`);
  }
  const rows: Array<{
    documentId: string;
    documentTitle: string;
    line: number;
    text: string;
    vector: number[];
  }> = [];

  for (const doc of company.documents) {
    const rules = splitPolicyDocument(doc.content);
    const vectors = await embedder.embed(rules.map((r) => r.content));
    for (let i = 0; i < rules.length; i += 1) {
      rows.push({
        documentId: doc.documentId,
        documentTitle: doc.title,
        line: rules[i]!.line,
        text: rules[i]!.content,
        vector: vectors[i]!,
      });
    }
  }

  const ranked = rows
    .map((r) => ({
      documentId: r.documentId,
      documentTitle: r.documentTitle,
      line: r.line,
      text: r.text,
      similarity: Math.round(cosineSimilarity(queryVector, r.vector) * 10_000) / 10_000,
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);

  const passing = ranked.filter((r) => r.similarity >= threshold);
  return {
    abstained: passing.length === 0,
    passages: passing,
    closestSimilarity: ranked[0]?.similarity ?? null,
    threshold,
  };
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const argv = process.argv.slice(2);
  const useProd = argv.includes("--prod");
  const useTestEmbedder =
    argv.includes("--test-embedder") || process.env.EMBEDDER_MODE === "test";
  const forceOffline = argv.includes("--offline");

  const suite = JSON.parse(
    fs.readFileSync(path.join(stepDir, "evals", "retrieval.json"), "utf8"),
  ) as RetrievalEvalSuite;

  const embedder: Embedder = useTestEmbedder
    ? createTestEmbedder()
    : (() => {
        const accountId = process.env.WORKERS_AI_ACCOUNT_ID?.trim() ?? "";
        const apiToken = process.env.WORKERS_AI_API_TOKEN?.trim() ?? "";
        if (
          !accountId ||
          !apiToken ||
          accountId.startsWith("replace-with-") ||
          apiToken.startsWith("replace-with-")
        ) {
          throw new Error(
            "Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in `.dev.vars`, or pass `--test-embedder --offline` for CI.",
          );
        }
        return createWorkersAiRestEmbedder({ accountId, apiToken });
      })();

  const sharedUrl = (
    useProd ? process.env.PROD_DATABASE_URL : process.env.DATABASE_URL
  )?.trim();
  const hasNeon = !forceOffline && !isPlaceholderPostgresUrl(sharedUrl);
  const rawEnterpriseUrl = (
    useProd
      ? process.env.PROD_ENTERPRISE_DATABASE_URL
      : process.env.ENTERPRISE_DATABASE_URL
  )?.trim();
  const enterpriseUrl = hasNeon
    ? rawEnterpriseUrl && !isPlaceholderPostgresUrl(rawEnterpriseUrl)
      ? rawEnterpriseUrl
      : deriveDedicatedDatabaseUrl(sharedUrl!, DEDICATED_ENTERPRISE_DB_NAME)
    : "";

  const threshold = resolveThreshold(
    embedder,
    "policy",
    process.env.SEARCH_SIMILARITY_THRESHOLD,
  );
  const productThreshold = resolveThreshold(
    embedder,
    "product",
    process.env.SEARCH_SIMILARITY_THRESHOLD,
  );

  console.log(
    `Running retrieval eval (${suite.policyQuestions.length} policy questions) with "${embedder.name}"` +
      ` against ${hasNeon ? (useProd ? "Neon prod" : "Neon dev") : "offline policy corpus"} at threshold=${threshold}:`,
  );

  const vectors = await embedder.embed(
    suite.policyQuestions.map((q) => q.question),
  );

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstains = 0;

  for (let i = 0; i < suite.policyQuestions.length; i += 1) {
    const q = suite.policyQuestions[i]!;
    const vec = vectors[i]!;
    const outcome = hasNeon
      ? await forTenant(
          {
            connectionString:
              q.orgId === DEMO_ENTERPRISE_ORG_ID ? enterpriseUrl : sharedUrl!,
            orgId: q.orgId,
          },
          (client) => searchPolicyPassages(client, q.orgId, vec, { threshold }),
        )
      : await runOfflineSearch(embedder, q.orgId, vec, threshold);

    if (q.abstain) {
      abstainTotal += 1;
      const ok = outcome.abstained && outcome.passages.length === 0;
      if (ok) correctAbstains += 1;
      console.log(
        `  [${ok ? "PASS" : "FAIL"}] ${q.id} (abstain): closest=${outcome.closestSimilarity ?? "none"} abstained=${outcome.abstained}`,
      );
    } else {
      answerableTotal += 1;
      const hit = outcome.passages.some(
        (p) =>
          p.documentId === q.expectedDocumentId && p.line === q.expectedLine,
      );
      if (hit) foundInTop3 += 1;
      const top = outcome.passages[0];
      console.log(
        `  [${hit ? "PASS" : "FAIL"}] ${q.id} (expect ${q.expectedDocumentId}:${q.expectedLine}): ` +
          `top=${top ? `${top.documentId}:${top.line} (${top.similarity})` : `ABSTAINED (closest ${outcome.closestSimilarity})`}`,
      );
    }
  }

  const top3Rate = answerableTotal === 0 ? 1 : foundInTop3 / answerableTotal;
  const abstainRate = abstainTotal === 0 ? 1 : correctAbstains / abstainTotal;

  console.log("");
  console.log(
    `Summary: found-in-top-three = ${foundInTop3}/${answerableTotal} (${Math.round(top3Rate * 100)}%), ` +
      `correct abstentions = ${correctAbstains}/${abstainTotal} (${Math.round(abstainRate * 100)}%), threshold = ${threshold}`,
  );

  // Also test the 3 product-code questions against Neon when connected.
  if (hasNeon && suite.productCodeQuestions.length > 0) {
    console.log("");
    console.log("Product-code comparison (semantic description search vs SKU exact match):");
    const codeVectors = await embedder.embed(
      suite.productCodeQuestions.map((c) => c.query),
    );
    for (let i = 0; i < suite.productCodeQuestions.length; i += 1) {
      const c = suite.productCodeQuestions[i]!;
      const conn =
        c.orgId === DEMO_ENTERPRISE_ORG_ID ? enterpriseUrl : sharedUrl!;
      const semantic = await forTenant({ connectionString: conn, orgId: c.orgId }, (client) =>
        findProductsByMeaning(client, c.orgId, codeVectors[i]!, {
          threshold: productThreshold,
          limit: 3,
        }),
      );
      const keyword = await forTenant({ connectionString: conn, orgId: c.orgId }, async (client) => {
        const res = await client.query<{ sku: string }>(
          `SELECT sku FROM public.products
           WHERE org_id = $1 AND (sku ILIKE $2 OR name ILIKE $2)
           LIMIT 3`,
          [c.orgId, `%${c.query}%`],
        );
        return res.rows.map((r) => r.sku);
      });
      const semTop = semantic.products[0]?.sku ?? "ABSTAINED";
      console.log(
        `  ${c.id} "${c.query}": semantic=${semTop} | keyword=${keyword.join(",") || "none"} (expected ${c.expectedSku})`,
      );
    }
  }

  if (foundInTop3 < answerableTotal || correctAbstains < abstainTotal) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Retrieval eval failed: ${message}`);
  process.exitCode = 1;
});
