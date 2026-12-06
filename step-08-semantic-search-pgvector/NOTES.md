https://learn-mcp-step-08.muhammadhuzaifa.workers.dev/mcp

# Step 08 Notes — Search by Meaning with pgvector: Answers That Cite or Abstain

Done when: `search_sales_policy`, `find_products`, and admin-only `add_policy_document` work in Claude and ChatGPT using `@cf/baai/bge-m3` embeddings stored in Neon `pgvector` under forced Row-Level Security, every policy answer cites `documentId` and `line` or abstains below threshold, and both the 16-test Vitest suite and 12-question retrieval eval pass.

## Project Defence Video (Milestone Gate)

- **Defence link (up to 5 min):** https://drive.google.com/file/d/1pTsTAdtHt7L2KOTdNO2L3q4MtyfTIY66/view?usp=sharing

## What Was Built

1. **pgvector on Neon Under Forced Row-Level Security (`db/migrations/0008_pgvector_policies_and_product_descriptions.sql`, `0009_hnsw_vector_indexes.sql`):**
   - Enabled `vector` inside the existing `neondb` (shared) and `stockroom_enterprise` (dedicated) databases—no separate vector database.
   - Added `public.policy_documents` and `public.policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`) with `org_id` leading every primary and foreign key, `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` & `WITH CHECK` on `current_setting('app.tenant_id', true)`), and `stockroom_app` (`NOBYPASSRLS`) least-privilege DML.
   - Added `description` + `description_embedding vector(1024)` to `public.products` and HNSW cosine indexes (`vector_cosine_ops`).
2. **Same-Model Embeddings & Offline Test Embedder (`src/embeddings.ts`, `scripts/embed.ts`):**
   - `@cf/baai/bge-m3` (1,024 dimensions) via the Worker's `AI` binding at runtime and via `WORKERS_AI_API_TOKEN` (never `CLOUDFLARE_API_TOKEN`) for `npm run embed`.
   - `assertEmbeddingDimensions` fails loudly if any vector is not 1,024 finite numbers.
   - Deterministic bag-of-words `createTestEmbedder()` selected via `EMBEDDER_MODE=test` (with `remoteBindings: false` in `vitest.config.ts`) for fast offline unit tests and CI (`.github/workflows/step-08-ci.yml`).
3. **Tenant-Scoped Search Tools (`src/policy-search.ts`, `src/policy-text.ts`, `src/server.ts`):**
   - `search_sales_policy` (read-only): embeds the question, runs inside `router.run(...)` with `hnsw.iterative_scan = relaxed_order`, returns up to 3 passages with `documentId`, `line`, and `similarity`, or `abstained: true` with `passages: []` below threshold.
   - `find_products` (read-only): searches `public.products.description_embedding` by meaning within the caller's company.
   - `add_policy_document` (admin-only): enforces `ctx.role === "admin"` (403 for members), splits one rule per line (`MAX_DOCUMENT_CHARS = 20,000`), embeds via `AI` binding, and replaces the previous version atomically in one transaction.

## Retrieval Eval Results (`evals/retrieval.json`)

- **Real `@cf/baai/bge-m3` run (`npm run eval:retrieval -- --prod`, `threshold = 0.62`):**
  - **Found-in-top-three:** **10 / 10 (100%)** — answerable questions scored `0.7335` to `0.8907` cosine similarity.
  - **Correct abstentions:** **2 / 2 (100%)** — `kd-6` scored `0.4933` (`abstained: true`), `ie-6` scored `0.4648` (`abstained: true`).
  - **Threshold chosen (`0.50` -> tuned to `0.62`):** At `0.50`, `kd-6` (`0.4933`) barely abstained, and live testing in ChatGPT showed a model-rephrased off-topic query (`"travel reimbursement limit"`) crossing `0.50` and returning an unrelated `discounts` line 3 rule. Raising the threshold to `0.62` sits cleanly inside the `[0.4933, 0.7335]` gap so rephrased off-topic queries abstain while all 10 policy answers pass with `+0.11` margin.
- **Offline CI run (`npm run eval:retrieval -- --test-embedder --offline`, `threshold = 0.25`):**
  - **Found-in-top-three:** **10 / 10 (100%)**, **Correct abstentions:** **2 / 2 (100%)**.
- **Product-code check (`sku-1` to `sku-3` on `bge-m3`):**
  - Semantic search scored **3 / 3** (`SKU-SAFFRON-50G`, `SKU-TEA-900G`, `SKU-RICE-25KG`) alongside exact keyword match (`3 / 3`) because these SKUs include subword stems (`SAFFRON`, `TEA`, `RICE`). Hybrid search was therefore not added yet; it becomes necessary once opaque numeric codes (such as `SKU-4471-B`) enter the question set.

## Index Check (`EXPLAIN`) & Cost Estimate

- **`npm run explain -- --prod`** (11 passages for `org_karachi_dist_shared`): Postgres chose `Bitmap Index Scan on policy_passages_org_document_idx` + `top-N heapsort` in **`0.134 ms`**. At a few dozen rows, scanning the tenant's rows is exact and faster than HNSW; HNSW matters once the table reaches thousands of rows (paired with `hnsw.iterative_scan = relaxed_order` so RLS filtering doesn't starve results).
- **Cost per 1,000 passages:** ~4 MB raw vector storage (`1024 * 4` bytes/row + HNSW overhead ~6–8 MB total); ~20–30k input tokens on `@cf/baai/bge-m3` (~150–300 Neurons on Workers AI, well inside the 10,000 Neurons/day free allowance).

## Tests

- `tsc --noEmit`: 0 errors.
- `npm test` (`vitest run` against `step-08-dev` Neon `neondb` + `stockroom_enterprise`): **16 / 16 passed** (`test/search/semantic-search.test.ts` 6/6 + `test/tenancy/multi-tenancy.test.ts` 10/10).

## Reflection

- **What I learned:** Keeping `pgvector` embeddings inside the same Neon PostgreSQL tables under `FORCE ROW LEVEL SECURITY` (`stockroom_app` with `NOBYPASSRLS` and `hnsw.iterative_scan = relaxed_order`), embedding both passages and questions with the exact same `@cf/baai/bge-m3` model, returning `(documentId, line)` citations or abstaining below a tuned `0.62` threshold, and guarding changes with a fixed 12-question retrieval eval set in CI prevents both cross-tenant leaks and confident wrong policy answers.
- **What was hard and how I got past it:** Hitting low disk space (`ENOSPC`) on `D:` during `npm install`, receiving HTTP 401 on the first Workers AI REST run when the token lacked `Workers AI: Edit` permission, and realizing demo company memberships needed re-linking after first sign-up on the fresh Step 08 D1 database took troubleshooting; linking `node_modules` via a directory junction, granting `Workers AI: Edit` on `WORKERS_AI_API_TOKEN` (kept separate from `CLOUDFLARE_API_TOKEN`), and re-running `tenants:demo` resolved all three cleanly.
- **What I will learn next on my own:** Next I want to study MCP Apps (`@modelcontextprotocol/ext-apps`), iframe sandboxing, host CSS variable theming, and payload budgeting before building interactive React widgets in Step 09.
