-- Migration 0009: HNSW vector indexes + tenant-leading btree (Step 08)
--
-- WHEN DOES AN INDEX MATTER?
--   With a few dozen passages Postgres reads the whole table in well under a millisecond and the
--   planner (correctly) chooses a sequential scan, which is also EXACT. An HNSW index trades a
--   little exactness for speed once a table reaches many thousands of rows. We add it now so the
--   schema is ready, and `npm run explain` shows whether the planner uses it at the current size.
--
-- HNSW + ROW-LEVEL SECURITY (important):
--   HNSW returns the nearest `hnsw.ef_search` (default 40) rows of the WHOLE table first; RLS and
--   `WHERE org_id = $1` then filter that candidate list. In a table shared by many companies a
--   small company could therefore get fewer than 3 results. Search code sets
--   `hnsw.iterative_scan = relaxed_order` (pgvector 0.8+) per transaction so the index keeps
--   scanning until enough rows for the signed-in company are found. The index never changes
--   WHICH rows a company may see; only forced RLS does that.
--
-- Cosine distance (`<=>`) pairs with `vector_cosine_ops`.

CREATE INDEX IF NOT EXISTS policy_passages_org_document_idx
  ON public.policy_passages (org_id, document_id);

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
