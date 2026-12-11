import { DurableObject } from "cloudflare:workers";

export interface UsageReservation {
  allowed: boolean;
  used: number;
  limit: number;
  period: string;
}

/** One strongly consistent counter per company and UTC month. */
export class BillingUsage extends DurableObject<Env> {
  async reserve(period: string, limit: number): Promise<UsageReservation> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const key = `usage:${period}`;
      const used = (await this.ctx.storage.get<number>(key)) ?? 0;
      if (used >= limit) {
        return { allowed: false, used, limit, period };
      }
      const next = used + 1;
      await this.ctx.storage.put(key, next);
      return { allowed: true, used: next, limit, period };
    });
  }

  async read(period: string, limit: number): Promise<UsageReservation> {
    const used = (await this.ctx.storage.get<number>(`usage:${period}`)) ?? 0;
    return { allowed: used < limit, used, limit, period };
  }
}

export function getBillingUsageStub(
  env: Env,
  orgId: string,
): DurableObjectStub<BillingUsage> {
  const id = env.BILLING_USAGE.idFromName(`org:${orgId}`);
  return env.BILLING_USAGE.get(id);
}
