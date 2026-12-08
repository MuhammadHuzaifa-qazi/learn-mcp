import { z } from "zod";
import { tenantKey, type TenantContext } from "./tenant";
import type { TenantRouter } from "./tenant-router";

export const FISCAL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export type FiscalMonth = (typeof FISCAL_MONTHS)[number];

export const companySettingsRecordSchema = z.strictObject({
  organizationId: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStart: z.enum(FISCAL_MONTHS),
  salesThreshold: z.number().nonnegative(),
  updatedByUserId: z.string().nullable(),
  updatedAt: z.string(),
});

export type CompanySettingsRecord = z.infer<typeof companySettingsRecordSchema>;

export interface CompanySettingsResult extends CompanySettingsRecord {
  cacheKey: string;
  cacheStatus: "hit" | "miss" | "updated";
}

export interface UpdateCompanySettingsInput {
  currency?: string;
  fiscalYearStart?: FiscalMonth;
  salesThreshold?: number;
}

export class ForbiddenRoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForbiddenRoleError";
  }
}

const SETTINGS_CACHE_TTL_SECONDS = 300;

function roundThreshold(raw: unknown): number {
  const num = Number(raw ?? 100_000);
  return Math.round(num * 100) / 100;
}

/**
 * Reads per-company settings for `ctx.orgId`, checking Workers KV under
 * `tenantKey(ctx, "settings")` (`org:<orgId>:settings`) first and falling back
 * to `public.company_settings` through the Tenant Router (under forced RLS).
 */
export async function getCompanySettings(
  kv: KVNamespace,
  router: TenantRouter,
  ctx: TenantContext,
): Promise<CompanySettingsResult> {
  const key = tenantKey(ctx, "settings");
  const cachedRaw = await kv.get(key, "json");

  if (cachedRaw !== null) {
    const parsed = companySettingsRecordSchema.safeParse(cachedRaw);
    if (parsed.success && parsed.data.organizationId === ctx.orgId) {
      return {
        ...parsed.data,
        cacheKey: key,
        cacheStatus: "hit",
      };
    }
  }

  const fromDb = await router.run(async (client) => {
    const res = await client.query<{
      org_id: string;
      currency: string;
      fiscal_year_start: FiscalMonth;
      sales_threshold: string;
      updated_by_user_id: string | null;
      updated_at: Date | string;
    }>(
      `SELECT
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold,
         updated_by_user_id,
         updated_at
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );

    const row = res.rows[0];
    if (!row) {
      return {
        organizationId: ctx.orgId,
        currency: "PKR",
        fiscalYearStart: "July" as FiscalMonth,
        salesThreshold: 100_000,
        updatedByUserId: null,
        updatedAt: new Date(0).toISOString(),
      } satisfies CompanySettingsRecord;
    }

    return {
      organizationId: row.org_id,
      currency: row.currency,
      fiscalYearStart: row.fiscal_year_start,
      salesThreshold: roundThreshold(row.sales_threshold),
      updatedByUserId: row.updated_by_user_id,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at).toISOString(),
    } satisfies CompanySettingsRecord;
  });

  await kv.put(key, JSON.stringify(fromDb), {
    expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
  });

  return {
    ...fromDb,
    cacheKey: key,
    cacheStatus: "miss",
  };
}

/**
 * Updates per-company settings in Neon (`public.company_settings` under forced RLS)
 * and immediately evicts `tenantKey(ctx, "settings")` from Workers KV.
 *
 * Restricted strictly to `admin` callers.
 */
export async function updateCompanySettings(
  kv: KVNamespace,
  router: TenantRouter,
  ctx: TenantContext,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettingsResult> {
  if (ctx.role !== "admin") {
    throw new ForbiddenRoleError(
      `403 Forbidden: update_company_settings requires the "admin" role in "${ctx.orgName}", ` +
        `but your current role is "${ctx.role}". Ask a company admin to update company settings.`,
    );
  }

  const key = tenantKey(ctx, "settings");
  const normalizedCurrency = input.currency?.trim().toUpperCase();

  const updated = await router.run(async (client) => {
    const existingRes = await client.query<{
      currency: string;
      fiscal_year_start: FiscalMonth;
      sales_threshold: string;
    }>(
      `SELECT currency, fiscal_year_start, sales_threshold
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );

    const current = existingRes.rows[0];
    const nextCurrency = normalizedCurrency ?? current?.currency ?? "PKR";
    const nextFiscal =
      input.fiscalYearStart ?? current?.fiscal_year_start ?? "July";
    const nextThreshold =
      input.salesThreshold !== undefined
        ? roundThreshold(input.salesThreshold)
        : roundThreshold(current?.sales_threshold ?? 100_000);

    const upsertRes = await client.query<{
      org_id: string;
      currency: string;
      fiscal_year_start: FiscalMonth;
      sales_threshold: string;
      updated_by_user_id: string | null;
      updated_at: Date | string;
    }>(
      `INSERT INTO public.company_settings (
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold,
         updated_by_user_id,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id) DO UPDATE SET
         currency = excluded.currency,
         fiscal_year_start = excluded.fiscal_year_start,
         sales_threshold = excluded.sales_threshold,
         updated_by_user_id = excluded.updated_by_user_id,
         updated_at = now()
       WHERE public.company_settings.org_id = $1
       RETURNING
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold,
         updated_by_user_id,
         updated_at`,
      [ctx.orgId, nextCurrency, nextFiscal, nextThreshold, ctx.userId],
    );

    const row = upsertRes.rows[0]!;
    return {
      organizationId: row.org_id,
      currency: row.currency,
      fiscalYearStart: row.fiscal_year_start,
      salesThreshold: roundThreshold(row.sales_threshold),
      updatedByUserId: row.updated_by_user_id,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at).toISOString(),
    } satisfies CompanySettingsRecord;
  });

  // Evict the cached settings and playbook entries so the next read fetches fresh Neon state
  // and any currency/threshold change immediately updates the company-playbook skill digest.
  await Promise.all([kv.delete(key), kv.delete(tenantKey(ctx, "playbook"))]);

  return {
    ...updated,
    cacheKey: key,
    cacheStatus: "updated",
  };
}
