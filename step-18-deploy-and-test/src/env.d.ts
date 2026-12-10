// Keeps Worker secrets and isolated Vitest fallbacks typed on `Env` and `Cloudflare.Env`
// even on a fresh clone before `.dev.vars` exists locally. `DB`, `TENANT_KV`, `HYPERDRIVE`,
// `HYPERDRIVE_ENTERPRISE`, `EVENT_DELIVERY_QUEUE` and `AI` are generated in `worker-configuration.d.ts` by `wrangler types`.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    SECURITY_HMAC_SECRET?: string;
    /** Optional connector fallbacks used only in isolated Vitest runs when Hyperdrive bindings are overridden. */
    APP_DATABASE_URL?: string;
    APP_ENTERPRISE_DATABASE_URL?: string;
    DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    /** `"test"` selects the offline embedder (unit tests and CI only; never set on a deployed Worker). */
    EMBEDDER_MODE?: string;
    /** Optional 0..1 operator override of the abstain threshold (default comes from the embedder). */
    SEARCH_SIMILARITY_THRESHOLD?: string;
  }
}

interface Env extends Cloudflare.Env {}
