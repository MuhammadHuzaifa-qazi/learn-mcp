/**
 * Embeddings for search by meaning (Step 10).
 *
 * Two embedders share one interface:
 *   - `createWorkersAiEmbedder(env.AI)`  the real model, `@cf/baai/bge-m3` on Workers AI (1,024 dims).
 *   - `createTestEmbedder()`             a deterministic, offline stand-in for unit tests and CI.
 *
 * Passages and questions MUST be embedded by the SAME embedder. Vectors from different models live
 * in different "spaces", so comparing them gives meaningless distances even if the lengths match.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

/** Largest batch sent to Workers AI in one call. */
export const EMBEDDING_BATCH_SIZE = 50;

export interface Embedder {
  readonly name: string;
  /** Cosine-similarity cut-off below which a search abstains for policy passages. */
  readonly defaultPolicyThreshold: number;
  /** Cut-off used by `find_products` (descriptions are looser matches than rules). */
  readonly defaultProductThreshold: number;
  embed(texts: string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** Fails loudly unless every vector has exactly `EMBEDDING_DIMENSIONS` finite numbers. */
export function assertEmbeddingDimensions(
  vectors: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `Embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} inputs.`,
    );
  }
  vectors.forEach((vec, idx) => {
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `Embedding ${idx} has ${Array.isArray(vec) ? vec.length : "no"} dimensions; expected ${EMBEDDING_DIMENSIONS} (the pgvector column is vector(${EMBEDDING_DIMENSIONS})).`,
      );
    }
    for (const n of vec) {
      if (typeof n !== "number" || !Number.isFinite(n)) {
        throw new EmbeddingError(`Embedding ${idx} contains a non-numeric value.`);
      }
    }
  });
  return vectors as number[][];
}

/** Formats a vector as a pgvector literal such as `[0.1,0.2,...]` (use with `$n::vector`). */
export function toPgVector(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Refusing to build a pgvector literal of length ${vector.length}; expected ${EMBEDDING_DIMENSIONS}.`,
    );
  }
  return `[${vector.join(",")}]`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Minimal view of the Workers AI binding so scripts and tests can supply their own. */
export interface AiRunner {
  run(model: string, inputs: { text: string[] }): Promise<unknown>;
}

function extractVectors(result: unknown): unknown {
  if (result && typeof result === "object" && "data" in result) {
    return (result as { data: unknown }).data;
  }
  return undefined;
}

async function embedInBatches(
  texts: string[],
  embedBatch: (batch: string[]) => Promise<unknown>,
): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
    out.push(...assertEmbeddingDimensions(await embedBatch(batch), batch.length));
  }
  return out;
}

/**
 * Real embeddings through the Workers AI binding (`env.AI`). The bge-m3 similarity scale puts
 * related texts roughly between 0.5 and 0.8 and unrelated texts below 0.45; the cut-offs below are
 * starting values that `npm run eval:retrieval` tunes against the question set.
 */
export function createWorkersAiEmbedder(ai: AiRunner): Embedder {
  return {
    name: EMBEDDING_MODEL,
    defaultPolicyThreshold: 0.62,
    defaultProductThreshold: 0.45,
    embed: (texts) =>
      embedInBatches(texts, async (batch) =>
        extractVectors(await ai.run(EMBEDDING_MODEL, { text: batch })),
      ),
  };
}

/**
 * Same call over Cloudflare's REST API, used ONLY by the local `npm run embed` /
 * `npm run eval:retrieval` scripts. The token comes from a git-ignored file under a name Wrangler
 * does not read (WORKERS_AI_API_TOKEN).
 */
export function createWorkersAiRestEmbedder(options: {
  accountId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Embedder {
  const doFetch = options.fetchImpl ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${EMBEDDING_MODEL}`;
  return createWorkersAiEmbedder({
    async run(_model, inputs) {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(inputs),
      });
      if (!res.ok) {
        throw new EmbeddingError(
          `Workers AI REST call failed with HTTP ${res.status}. Check WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN.`,
        );
      }
      const json = (await res.json()) as { result?: unknown };
      return json.result;
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Deterministic test embedder
// ---------------------------------------------------------------------------------------------

const STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from",
  "have", "how", "i", "if", "in", "is", "it", "its", "may", "me", "my", "of", "on", "or", "our",
  "so", "that", "the", "their", "there", "they", "this", "to", "we", "what", "when", "which",
  "who", "will", "with", "you", "your", "give", "get", "got", "us",
]);

/** Lower-cases, splits on non-alphanumerics, drops stopwords and strips a plural `s`. */
export function tokenizeForTestEmbedder(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9%]+/g) ?? [])
    .filter((t) => !STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));
}

function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Bag-of-words hashed into 1,024 buckets, then L2-normalised. It only understands shared WORDS
 * (not meaning), which is enough to keep CI deterministic, offline and free; the real model is
 * measured separately by `npm run eval:retrieval`.
 */
export function createTestEmbedder(): Embedder {
  return {
    name: "deterministic-test-embedder",
    defaultPolicyThreshold: 0.25,
    defaultProductThreshold: 0.15,
    async embed(texts) {
      return texts.map((text) => {
        const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        for (const token of tokenizeForTestEmbedder(text)) {
          const bucket = fnv1a(token) % EMBEDDING_DIMENSIONS;
          vec[bucket] = (vec[bucket] ?? 0) + 1;
        }
        const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
        return norm === 0 ? vec : vec.map((x) => x / norm);
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Worker-side selection
// ---------------------------------------------------------------------------------------------

export interface EmbeddingEnv {
  AI?: AiRunner;
  /** `"test"` selects the offline embedder. Never set it on a deployed Worker. */
  EMBEDDER_MODE?: string;
  SEARCH_SIMILARITY_THRESHOLD?: string;
}

export function createEmbedderFromEnv(env: EmbeddingEnv): Embedder {
  if (env.EMBEDDER_MODE === "test") {
    return createTestEmbedder();
  }
  if (!env.AI) {
    throw new EmbeddingError(
      "The Workers AI binding (AI) is not configured, so search by meaning is unavailable.",
    );
  }
  return createWorkersAiEmbedder(env.AI);
}

/** Optional operator override (`SEARCH_SIMILARITY_THRESHOLD` between 0 and 1), else the embedder default. */
export function resolveThreshold(
  embedder: Embedder,
  kind: "policy" | "product",
  override: string | undefined,
): number {
  const parsed = override === undefined || override.trim() === "" ? NaN : Number(override);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
    return parsed;
  }
  return kind === "policy" ? embedder.defaultPolicyThreshold : embedder.defaultProductThreshold;
}
