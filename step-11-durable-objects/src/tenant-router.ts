import type { Client } from "pg";
import { forTenant } from "./db/client";
import type {
  DatabaseBindingName,
  IsolationTier,
  TenantContext,
} from "./tenant";

export interface TenantDirectoryRecord {
  orgId: string;
  tier: IsolationTier;
  databaseBinding: DatabaseBindingName;
  status: "active" | "closed";
  createdAt: string;
  updatedAt: string;
}

export interface TenantRouterBindings {
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  APP_DATABASE_URL?: string;
  APP_ENTERPRISE_DATABASE_URL?: string;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

/**
 * Resolves the target database connection string strictly from the tenant's
 * verified `databaseBinding` (`"HYPERDRIVE"` for `shared` vs `"HYPERDRIVE_ENTERPRISE"`
 * for `enterprise`).
 *
 * Production and `npm run dev` connect exclusively through Cloudflare Hyperdrive
 * as `stockroom_app` (`NOBYPASSRLS`) with query caching disabled.
 */
export function resolveTenantConnectionString(
  env: TenantRouterBindings,
  ctx: Pick<TenantContext, "tier" | "databaseBinding">,
): string | undefined {
  if (
    ctx.databaseBinding === "HYPERDRIVE_ENTERPRISE" ||
    ctx.tier === "enterprise"
  ) {
    const enterpriseHyperdrive =
      env.HYPERDRIVE_ENTERPRISE?.connectionString?.trim();
    if (enterpriseHyperdrive) {
      return enterpriseHyperdrive;
    }
    const appEnterprise = env.APP_ENTERPRISE_DATABASE_URL?.trim();
    if (appEnterprise) {
      return appEnterprise;
    }
    const directEnterprise = env.ENTERPRISE_DATABASE_URL?.trim();
    return directEnterprise || undefined;
  }

  const sharedHyperdrive = env.HYPERDRIVE?.connectionString?.trim();
  if (sharedHyperdrive) {
    return sharedHyperdrive;
  }
  const appShared = env.APP_DATABASE_URL?.trim();
  if (appShared) {
    return appShared;
  }
  const directShared = env.DATABASE_URL?.trim();
  return directShared || undefined;
}

/**
 * Routes a tenant's SQL work to either the shared Neon database (`HYPERDRIVE`) or
 * the company's dedicated Neon database (`HYPERDRIVE_ENTERPRISE`), opening a single
 * transaction with `set_config('app.tenant_id', $1, true)` on whichever database
 * serves that company.
 *
 * Tools, resources, and prompts call `router.run(fn)` (or `withTenantDb(env, ctx, fn)`)
 * without ever knowing whether the caller's company is on the `shared` or `enterprise` tier.
 */
export async function withTenantDb<T>(
  env: TenantRouterBindings,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const connectionString = resolveTenantConnectionString(env, ctx);
  if (!connectionString) {
    throw new Error(
      `Database connection for binding "${ctx.databaseBinding}" is not configured.`,
    );
  }
  const viaHyperdrive =
    ctx.databaseBinding === "HYPERDRIVE_ENTERPRISE" || ctx.tier === "enterprise"
      ? Boolean(env.HYPERDRIVE_ENTERPRISE?.connectionString?.trim())
      : Boolean(env.HYPERDRIVE?.connectionString?.trim());
  return forTenant(
    {
      connectionString,
      orgId: ctx.orgId,
      viaHyperdrive,
    },
    fn,
  );
}

export interface TenantRouter {
  /** Execute a transaction-scoped query block against the tenant's assigned database. */
  run: <T>(fn: (client: Client) => Promise<T>) => Promise<T>;
}

export function createTenantRouter(
  env: TenantRouterBindings,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
): TenantRouter {
  return {
    run: <T>(fn: (client: Client) => Promise<T>) => withTenantDb(env, ctx, fn),
  };
}

/**
 * Upserts a company's isolation tier and Hyperdrive binding in the D1 `tenants`
 * routing table. Called automatically with `tier = "shared"` on personal/standard
 * company creation and with `tier = "enterprise"` when onboarding an enterprise silo.
 */
export async function upsertTenantDirectoryEntry(
  db: D1Database,
  input: {
    orgId: string;
    tier: IsolationTier;
    databaseBinding?: DatabaseBindingName;
    status?: "active" | "closed";
  },
): Promise<TenantDirectoryRecord> {
  const orgId = input.orgId.trim();
  if (!orgId) {
    throw new Error("Cannot register a tenant with an empty orgId.");
  }
  const tier: IsolationTier = input.tier;
  const databaseBinding: DatabaseBindingName =
    input.databaseBinding ??
    (tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE");
  const status = input.status ?? "active";
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT ("org_id") DO UPDATE SET
         "tier" = excluded."tier",
         "database_binding" = excluded."database_binding",
         "status" = excluded."status",
         "updated_at" = excluded."updated_at"`,
    )
    .bind(orgId, tier, databaseBinding, status, now, now)
    .run();

  return {
    orgId,
    tier,
    databaseBinding,
    status,
    createdAt: now,
    updatedAt: now,
  };
}
