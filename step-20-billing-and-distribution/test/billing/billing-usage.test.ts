import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("company billing Durable Object", () => {
  it("serializes concurrent reservations and never crosses the monthly limit", async () => {
    const stub = env.BILLING_USAGE.get(env.BILLING_USAGE.idFromName(`org:billing-test-${crypto.randomUUID()}`));
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.reserve("2026-12", 5)));
    expect(results.filter((result) => result.allowed)).toHaveLength(5);
    expect(Math.max(...results.map((result) => result.used))).toBe(5);
  });

  it("keeps usage periods separate for the same company", async () => {
    const stub = env.BILLING_USAGE.get(env.BILLING_USAGE.idFromName(`org:billing-period-${crypto.randomUUID()}`));
    await stub.reserve("2026-12", 2);
    await stub.reserve("2026-12", 2);
    const nextMonth = await stub.reserve("2027-01", 2);
    expect(nextMonth.allowed).toBe(true);
    expect(nextMonth.used).toBe(1);
  });
});
