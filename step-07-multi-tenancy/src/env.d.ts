// Keeps Worker secrets and isolated Vitest fallbacks typed on `Env` even on a
// fresh clone before `.dev.vars` exists locally. `DB`, `TENANT_KV`, `HYPERDRIVE`,
// and `HYPERDRIVE_ENTERPRISE` are generated in `worker-configuration.d.ts` by `wrangler types`.
interface Env {
  BETTER_AUTH_SECRET: string;
  /** Optional connector fallbacks used only in isolated Vitest runs when Hyperdrive bindings are overridden. */
  APP_DATABASE_URL?: string;
  APP_ENTERPRISE_DATABASE_URL?: string;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}
