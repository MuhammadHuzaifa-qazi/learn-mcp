import { withPgClient } from "./db/client";
import type { TenantContext } from "./tenant";
import { createTenantRouter } from "./tenant-router";
import type { TenantRouterBindings } from "./tenant-router";

export const BILLING_PLANS = ["free", "pro", "team"] as const;
export type BillingPlanId = (typeof BILLING_PLANS)[number];

export interface BillingPlan {
  planId: BillingPlanId;
  displayName: string;
  monthlyToolLimit: number;
  stripePriceId: string;
}

export interface BillingSnapshot extends BillingPlan {
  used: number;
  period: string;
  remaining: number;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: string | null;
}

export class BillingLimitError extends Error {
  constructor(public readonly snapshot: BillingSnapshot, public readonly upgradeUrl: string) {
    super(
      `Monthly plan limit reached for ${snapshot.displayName}: ${snapshot.used}/${snapshot.monthlyToolLimit} calls used in ${snapshot.period}. ` +
        `The limit resets next month. Upgrade at ${upgradeUrl}.`,
    );
    this.name = "BillingLimitError";
  }
}

function periodNow(date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

function envString(env: Env, key: keyof Env): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function upgradeUrl(env: Env, plan: BillingPlanId): string {
  const base = envString(env, "BETTER_AUTH_URL") || "https://example.invalid";
  return `${base}/billing/checkout?plan=${encodeURIComponent(plan)}`;
}

export async function loadBilling(
  env: TenantRouterBindings,
  ctx: TenantContext,
): Promise<BillingPlan & { stripeSubscriptionId: string | null; currentPeriodEnd: string | null }> {
  const router = createTenantRouter(env, ctx);
  return router.run(async (client) => {
    const row = await client.query<{
      plan_id: BillingPlanId;
      display_name: string;
      monthly_tool_limit: number;
      stripe_price_id: string;
      stripe_subscription_id: string | null;
      current_period_end: Date | null;
    }>(
      `SELECT p.plan_id, p.display_name, p.monthly_tool_limit, p.stripe_price_id,
              b.stripe_subscription_id, b.current_period_end
       FROM public.billing_plans p
       LEFT JOIN public.company_billing b ON b.plan_id = p.plan_id AND b.org_id = $1
       WHERE p.plan_id = COALESCE(b.plan_id, 'free') AND p.active = true`,
      [ctx.orgId],
    );
    const value = row.rows[0];
    if (!value) throw new Error("No active billing plan is configured for this company.");
    return {
      planId: value.plan_id,
      displayName: value.display_name,
      monthlyToolLimit: value.monthly_tool_limit,
      stripePriceId: value.stripe_price_id,
      stripeSubscriptionId: value.stripe_subscription_id,
      currentPeriodEnd: value.current_period_end?.toISOString() ?? null,
    };
  });
}

/** Runtime check for queued paid work; the role and membership are checked separately. */
export async function assertPaidPlanAtRuntime(env: TenantRouterBindings, ctx: TenantContext): Promise<void> {
  const plan = await loadBilling(env, ctx);
  if (plan.planId === "free") {
    throw new Error(`Queued work stopped: company "${ctx.orgName}" no longer has an active paid plan.`);
  }
}

export async function reserveToolUsage(env: Env, ctx: TenantContext): Promise<BillingSnapshot> {
  const plan = await loadBilling(env, ctx);
  const period = periodNow();
  const usage = env.BILLING_USAGE.get(env.BILLING_USAGE.idFromName(`org:${ctx.orgId}`));
  const reservation = await usage.reserve(period, plan.monthlyToolLimit);
  const snapshot: BillingSnapshot = {
    ...plan,
    used: reservation.used,
    period,
    remaining: Math.max(0, plan.monthlyToolLimit - reservation.used),
  };
  if (!reservation.allowed) throw new BillingLimitError(snapshot, upgradeUrl(env, "pro"));
  return snapshot;
}

export async function getBillingSnapshot(env: Env, ctx: TenantContext): Promise<BillingSnapshot> {
  const plan = await loadBilling(env, ctx);
  const period = periodNow();
  const usage = env.BILLING_USAGE.get(env.BILLING_USAGE.idFromName(`org:${ctx.orgId}`));
  const reservation = await usage.read(period, plan.monthlyToolLimit);
  return {
    ...plan,
    used: reservation.used,
    period,
    remaining: Math.max(0, plan.monthlyToolLimit - reservation.used),
  };
}

async function stripeRequest(env: Env, body: URLSearchParams): Promise<{ id: string; url: string }> {
  const key = envString(env, "STRIPE_SECRET_KEY");
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured.");
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const data = (await response.json()) as { id?: string; url?: string; error?: { message?: string } };
  if (!response.ok || !data.id || !data.url) throw new Error(data.error?.message ?? "Stripe Checkout session creation failed.");
  return { id: data.id, url: data.url };
}

export async function createCheckoutSession(env: Env, ctx: TenantContext, planId: BillingPlanId): Promise<string> {
  if (ctx.role !== "admin") throw new Error("Only a company owner or admin can start an upgrade.");
  if (planId === "free") throw new Error("The Free plan does not require checkout.");
  const plan = await loadBilling(env, ctx);
  const origin = envString(env, "BETTER_AUTH_URL");
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": planId === "pro" ? envString(env, "STRIPE_PRICE_PRO") : envString(env, "STRIPE_PRICE_TEAM"),
    "line_items[0][quantity]": "1",
    success_url: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing/cancelled`,
    "metadata[plan_id]": planId,
  });
  const session = await stripeRequest(env, body);
  await createTenantRouter(env, ctx).run(async (client) => {
    await client.query(
      `INSERT INTO public.stripe_checkout_sessions(session_id, org_id, requested_plan_id)
       VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING`,
      [session.id, ctx.orgId, planId],
    );
  });
  return session.url;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyStripeSignature(raw: string, signature: string, secret: string): Promise<boolean> {
  const entries = signature.split(",").map((part) => part.split("=", 2) as [string, string]);
  const timestamp = entries.find(([key]) => key === "t")?.[1];
  const signatures = entries.filter(([key]) => key === "v1").map(([, value]) => value);
  if (!timestamp || signatures.length === 0 || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${raw}`)));
  return signatures.some((candidate) => candidate.length === expected.length && candidate === expected);
}

export async function handleStripeWebhook(env: Env, request: Request): Promise<Response> {
  const raw = await request.text();
  const secret = envString(env, "STRIPE_WEBHOOK_SECRET");
  const signature = request.headers.get("stripe-signature") ?? "";
  if (!secret || !(await verifyStripeSignature(raw, signature, secret))) return new Response("Invalid Stripe signature", { status: 400 });
  const event = JSON.parse(raw) as { id: string; type: string; created: number; data?: { object?: Record<string, unknown> } };
  const connection = env.HYPERDRIVE?.connectionString || envString(env, "DATABASE_URL");
  const claimed = await withPgClient(connection, async (client) => (await client.query<{ claimed: boolean }>(
    "SELECT public.billing_claim_event($1, $2, to_timestamp($3)) AS claimed", [event.id, event.type, event.created],
  )).rows[0]?.claimed === true, { viaHyperdrive: Boolean(env.HYPERDRIVE?.connectionString) });
  if (!claimed) return new Response("Already processed", { status: 200 });

  const object = event.data?.object ?? {};
  const sessionId = typeof object.id === "string" && event.type.startsWith("checkout.session") ? object.id : null;
  const subscriptionId = event.type.startsWith("customer.subscription")
    ? (typeof object.id === "string" ? object.id : null)
    : (typeof object.subscription === "string" ? object.subscription : null);
  const lookupId = sessionId ?? (typeof object.metadata === "object" && object.metadata && typeof (object.metadata as Record<string, unknown>).checkout_session_id === "string" ? (object.metadata as Record<string, string>).checkout_session_id : null);
  if (!lookupId && !subscriptionId) return new Response("Ignored event", { status: 200 });
  const lookup = await withPgClient(connection, async (client) => (await client.query<{ org_id: string; requested_plan_id: BillingPlanId }>(
    event.type.startsWith("customer.subscription")
      ? "SELECT * FROM public.billing_lookup_subscription_org($1)"
      : "SELECT * FROM public.billing_lookup_checkout_org($1)",
    [lookupId ?? subscriptionId],
  )).rows[0], { viaHyperdrive: Boolean(env.HYPERDRIVE?.connectionString) });
  if (!lookup) return new Response("Unknown checkout session", { status: 200 });
  const planId: BillingPlanId = event.type === "customer.subscription.deleted" ? "free" : lookup.requested_plan_id;
  await withPgClient(connection, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [lookup.org_id]);
      await client.query(
        `INSERT INTO public.company_billing(org_id, plan_id, stripe_subscription_id, plan_changed_at, updated_at)
         VALUES ($1, $2, $3, to_timestamp($4), now())
         ON CONFLICT (org_id) DO UPDATE SET plan_id = excluded.plan_id,
           stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, company_billing.stripe_subscription_id),
           plan_changed_at = excluded.plan_changed_at, updated_at = now()
         WHERE company_billing.plan_changed_at <= excluded.plan_changed_at`,
        [lookup.org_id, planId, subscriptionId, event.created],
      );
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  }, { viaHyperdrive: Boolean(env.HYPERDRIVE?.connectionString) });
  return new Response("ok", { status: 200 });
}
