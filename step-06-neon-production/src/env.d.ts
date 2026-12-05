// Keeps Worker secrets and optional test fallbacks typed on `Env` even on a
// fresh clone before `.dev.vars` exists locally. `DB` and `HYPERDRIVE` bindings
// are generated in `worker-configuration.d.ts` by `wrangler types`.
interface Env {
  BETTER_AUTH_SECRET: string;
  /** Optional fallback used only in isolated Vitest runs. */
  APP_DATABASE_URL?: string;
  DATABASE_URL?: string;
}
