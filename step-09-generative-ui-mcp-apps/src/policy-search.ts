/**
 * Tenant-scoped search by meaning (Step 09).
 *
 * Every function here receives a `pg` client that is ALREADY inside a tenant transaction
 * (`router.run(...)` / `withTenantDb(...)` has run `set_config('app.tenant_id', ..., true)`), and
 * every statement ALSO carries an explicit `WHERE org_id = $1` (defence in depth). The company ID
 * always comes from the verified token, never from tool input.
 */
import type { Client } from "pg";
import { toPgVector } from "./embeddings.ts";
import type { PolicyRule } from "./policy-text.ts";

export const SEARCH_RESULT_LIMIT = 3;

export interface PolicyCitation {
  documentId: string;
  documentTitle: string;
  line: number;
  text: string;
  similarity: number;
}

export interface PolicySearchOutcome {
  abstained: boolean;
  passages: PolicyCitation[];
  /** Best similarity seen even when abstaining, so thresholds can be tuned. */
  closestSimilarity: number | null;
  threshold: number;
}

export interface ProductMatch {
  productId: string;
  sku: string;
  name: string;
  description: string;
  catalogPrice: number;
  similarity: number;
}

export interface ProductSearchOutcome {
  abstained: boolean;
  products: ProductMatch[];
  closestSimilarity: number | null;
  threshold: number;
}

function round4(value: unknown): number {
  return Math.round(Number(value) * 10_000) / 10_000;
}

/**
 * pgvector 0.8+: keep scanning an HNSW index until enough rows survive row-level security and
 * the `org_id` filter. Harmless (a no-op custom setting) on older versions.
 */
async function allowIterativeIndexScan(client: Client): Promise<void> {
  await client.query(
    "SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)",
  );
}

export async function searchPolicyPassages(
  client: Client,
  orgId: string,
  queryVector: number[],
  options: { threshold: number; limit?: number },
): Promise<PolicySearchOutcome> {
  const limit = options.limit ?? SEARCH_RESULT_LIMIT;
  await allowIterativeIndexScan(client);

  const res = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number | string;
  }>(
    `SELECT
       p.document_id,
       d.title,
       p.line,
       p.content,
       1 - (p.embedding <=> $2::vector) AS similarity
     FROM public.policy_passages p
     JOIN public.policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector
     LIMIT $3`,
    [orgId, toPgVector(queryVector), limit],
  );

  const ranked: PolicyCitation[] = res.rows.map((row) => ({
    documentId: row.document_id,
    documentTitle: row.title,
    line: row.line,
    text: row.content,
    similarity: round4(row.similarity),
  }));

  const passing = ranked.filter((p) => p.similarity >= options.threshold);
  return {
    abstained: passing.length === 0,
    passages: passing,
    closestSimilarity: ranked[0]?.similarity ?? null,
    threshold: options.threshold,
  };
}

export async function findProductsByMeaning(
  client: Client,
  orgId: string,
  queryVector: number[],
  options: { threshold: number; limit?: number },
): Promise<ProductSearchOutcome> {
  const limit = options.limit ?? SEARCH_RESULT_LIMIT;
  await allowIterativeIndexScan(client);

  const res = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    description: string;
    catalog_price: string;
    similarity: number | string;
  }>(
    `SELECT
       product_id,
       sku,
       name,
       description,
       catalog_price,
       1 - (description_embedding <=> $2::vector) AS similarity
     FROM public.products
     WHERE org_id = $1
       AND active = true
       AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $2::vector
     LIMIT $3`,
    [orgId, toPgVector(queryVector), limit],
  );

  const ranked: ProductMatch[] = res.rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    description: row.description,
    catalogPrice: Math.round(Number(row.catalog_price) * 100) / 100,
    similarity: round4(row.similarity),
  }));

  const passing = ranked.filter((p) => p.similarity >= options.threshold);
  return {
    abstained: passing.length === 0,
    products: passing,
    closestSimilarity: ranked[0]?.similarity ?? null,
    threshold: options.threshold,
  };
}

export interface ReplaceDocumentResult {
  documentId: string;
  title: string;
  passagesStored: number;
  replacedPassages: number;
}

/**
 * Replaces the previous version of one document for the company in the CURRENT transaction
 * (the caller runs this inside `router.run`, so delete + upsert + inserts commit or roll back
 * together). Embeddings are computed BEFORE opening the transaction.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  userId: string,
  input: {
    documentId: string;
    title: string;
    rules: PolicyRule[];
    vectors: number[][];
  },
): Promise<ReplaceDocumentResult> {
  if (input.rules.length !== input.vectors.length) {
    throw new Error("Each rule needs exactly one embedding vector.");
  }

  const deleted = await client.query(
    `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
    [orgId, input.documentId],
  );

  await client.query(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = excluded.title,
       updated_by = excluded.updated_by,
       updated_at = now()`,
    [orgId, input.documentId, input.title, userId],
  );

  for (let i = 0; i < input.rules.length; i += 1) {
    const rule = input.rules[i]!;
    await client.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, input.documentId, rule.line, rule.content, toPgVector(input.vectors[i]!)],
    );
  }

  return {
    documentId: input.documentId,
    title: input.title,
    passagesStored: input.rules.length,
    replacedPassages: deleted.rowCount ?? 0,
  };
}

/** Writes a product's plain-sentence description and its embedding for one company. */
export async function setProductDescriptionEmbedding(
  client: Client,
  orgId: string,
  sku: string,
  description: string,
  vector: number[],
): Promise<boolean> {
  const res = await client.query(
    `UPDATE public.products
     SET description = $3, description_embedding = $4::vector
     WHERE org_id = $1 AND sku = $2`,
    [orgId, sku, description, toPgVector(vector)],
  );
  return (res.rowCount ?? 0) > 0;
}
