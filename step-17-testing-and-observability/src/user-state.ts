import { DurableObject } from "cloudflare:workers";
import type { CreatableOrderStatus } from "./production-tools.ts";
import { tenantObjectName, type TenantContext } from "./tenant.ts";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface EventSubscription {
  subscriptionId: string;
  eventName: "order.created" | "sales.threshold_reached";
  webhookUrl: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface DraftOrderLine {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  /** Stable idempotency key used as `orderId` when submitting to Neon. */
  draftOrderId: string;
  customerId: string | null;
  orderDate: string | null;
  status: CreatableOrderStatus;
  items: DraftOrderLine[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AddToDraftInput {
  customerId?: string;
  orderDate?: string;
  status?: CreatableOrderStatus;
  items?: DraftOrderLine[];
  replaceQuantity?: boolean;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  used: number;
  retryAfterSeconds: number;
  resetAt: string;
}

function generateDraftOrderId(nowMs: number): string {
  const datePart = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.randomUUID().slice(0, 8).toUpperCase();
  return `ORD-DRAFT-${datePart}-${suffix}`;
}

/**
 * Per-user strongly consistent Durable Object (`org:<orgId>:user:<userId>`).
 *
 * Holds short-lived per-user state that does not belong in Neon or KV:
 * 1. An in-progress draft order built across multiple MCP tool calls.
 * 2. An exact sliding-window write-tool rate-limit counter (20 calls / minute).
 * 3. A 24-hour alarm that automatically clears abandoned drafts.
 */
export class UserState extends DurableObject<Env> {
  private static readonly DRAFT_KEY = "draft";
  private static readonly RATE_LIMIT_KEY = "rate_limit_timestamps";
  private static readonly EVENT_SUBSCRIPTIONS_KEY = "event_subscriptions";
  private static readonly EVENT_CLAIMS_PREFIX = "event_claim:";

  async consumeWriteRateLimit(
    nowMs: number = Date.now(),
  ): Promise<RateLimitCheckResult> {
    const windowCutoff = nowMs - WRITE_RATE_LIMIT_WINDOW_MS;
    const stored =
      (await this.ctx.storage.get<number[]>(UserState.RATE_LIMIT_KEY)) ?? [];
    const recent = stored.filter((ts) => ts > windowCutoff);

    if (recent.length >= WRITE_RATE_LIMIT_MAX) {
      if (recent.length !== stored.length) {
        await this.ctx.storage.put(UserState.RATE_LIMIT_KEY, recent);
      }
      const oldest = recent[0]!;
      const resetAtMs = oldest + WRITE_RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: 0,
        used: recent.length,
        retryAfterSeconds,
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }

    recent.push(nowMs);
    await this.ctx.storage.put(UserState.RATE_LIMIT_KEY, recent);

    const oldest = recent[0]!;
    const resetAtMs = oldest + WRITE_RATE_LIMIT_WINDOW_MS;
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - recent.length),
      used: recent.length,
      retryAfterSeconds: 0,
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  async getRateLimitStatus(
    nowMs: number = Date.now(),
  ): Promise<RateLimitCheckResult> {
    const windowCutoff = nowMs - WRITE_RATE_LIMIT_WINDOW_MS;
    const stored =
      (await this.ctx.storage.get<number[]>(UserState.RATE_LIMIT_KEY)) ?? [];
    const recent = stored.filter((ts) => ts > windowCutoff);

    const oldest = recent[0];
    const resetAtMs =
      oldest !== undefined
        ? oldest + WRITE_RATE_LIMIT_WINDOW_MS
        : nowMs + WRITE_RATE_LIMIT_WINDOW_MS;
    const allowed = recent.length < WRITE_RATE_LIMIT_MAX;

    return {
      allowed,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - recent.length),
      used: recent.length,
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  async getDraft(): Promise<DraftOrder | null> {
    const draft = await this.ctx.storage.get<DraftOrder>(UserState.DRAFT_KEY);
    return draft ?? null;
  }

  async upsertEventSubscription(input: {
    eventName: EventSubscription["eventName"];
    webhookUrl: string | null;
    subscriptionId?: string;
  }): Promise<EventSubscription> {
    const now = new Date();
    const subscriptionId = input.subscriptionId?.trim() || `${input.eventName}:${crypto.randomUUID()}`;
    const subscription: EventSubscription = {
      subscriptionId,
      eventName: input.eventName,
      webhookUrl: input.webhookUrl,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000).toISOString(),
    };
    const current = (await this.ctx.storage.get<EventSubscription[]>(UserState.EVENT_SUBSCRIPTIONS_KEY)) ?? [];
    const next = current.filter((item) => item.subscriptionId !== subscriptionId);
    next.push(subscription);
    await this.ctx.storage.put(UserState.EVENT_SUBSCRIPTIONS_KEY, next);
    return subscription;
  }

  async listEventSubscriptions(): Promise<EventSubscription[]> {
    const current = (await this.ctx.storage.get<EventSubscription[]>(UserState.EVENT_SUBSCRIPTIONS_KEY)) ?? [];
    const now = Date.now();
    const active = current.filter((item) => Date.parse(item.expiresAt) > now);
    if (active.length !== current.length) await this.ctx.storage.put(UserState.EVENT_SUBSCRIPTIONS_KEY, active);
    return active;
  }

  async removeEventSubscription(subscriptionId: string): Promise<boolean> {
    const current = (await this.ctx.storage.get<EventSubscription[]>(UserState.EVENT_SUBSCRIPTIONS_KEY)) ?? [];
    const next = current.filter((item) => item.subscriptionId !== subscriptionId);
    if (next.length === current.length) return false;
    await this.ctx.storage.put(UserState.EVENT_SUBSCRIPTIONS_KEY, next);
    return true;
  }

  async claimEventDelivery(subscriptionId: string, eventId: string): Promise<boolean> {
    const key = `${UserState.EVENT_CLAIMS_PREFIX}${subscriptionId}:${eventId}`;
    if (await this.ctx.storage.get<boolean>(key)) return false;
    await this.ctx.storage.put(key, true);
    return true;
  }

  async releaseEventDelivery(subscriptionId: string, eventId: string): Promise<void> {
    await this.ctx.storage.delete(`${UserState.EVENT_CLAIMS_PREFIX}${subscriptionId}:${eventId}`);
  }

  async addToDraft(
    input: AddToDraftInput,
    nowMs: number = Date.now(),
  ): Promise<DraftOrder> {
    const existing = await this.ctx.storage.get<DraftOrder>(UserState.DRAFT_KEY);
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + DRAFT_TTL_MS).toISOString();

    const draft: DraftOrder = existing
      ? {
          ...existing,
          items: existing.items.map((item) => ({ ...item })),
        }
      : {
          draftOrderId: generateDraftOrderId(nowMs),
          customerId: null,
          orderDate: null,
          status: "pending",
          items: [],
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt: expiresAtIso,
        };

    if (input.customerId !== undefined) {
      const trimmedCustomer = input.customerId.trim();
      if (trimmedCustomer.length > 0) {
        draft.customerId = trimmedCustomer;
      }
    }

    if (input.orderDate !== undefined) {
      const trimmedDate = input.orderDate.trim();
      draft.orderDate = trimmedDate.length > 0 ? trimmedDate : null;
    }

    if (input.status !== undefined) {
      draft.status = input.status;
    }

    if (input.items && input.items.length > 0) {
      for (const incoming of input.items) {
        const productId = incoming.productId.trim();
        if (!productId || !Number.isInteger(incoming.quantity) || incoming.quantity <= 0) {
          continue;
        }
        const normalized = productId.toUpperCase();
        const existingLine = draft.items.find(
          (line) => line.productId.trim().toUpperCase() === normalized,
        );
        if (existingLine) {
          existingLine.quantity = input.replaceQuantity
            ? incoming.quantity
            : existingLine.quantity + incoming.quantity;
        } else {
          draft.items.push({ productId, quantity: incoming.quantity });
        }
      }
    }

    draft.updatedAt = nowIso;
    draft.expiresAt = expiresAtIso;

    await this.ctx.storage.put(UserState.DRAFT_KEY, draft);
    await this.ctx.storage.setAlarm(nowMs + DRAFT_TTL_MS);

    return draft;
  }

  async clearDraft(): Promise<{
    cleared: boolean;
    previousDraftOrderId: string | null;
  }> {
    const existing = await this.ctx.storage.get<DraftOrder>(UserState.DRAFT_KEY);
    await this.ctx.storage.delete(UserState.DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return {
      cleared: Boolean(existing),
      previousDraftOrderId: existing?.draftOrderId ?? null,
    };
  }

  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(UserState.DRAFT_KEY);
    if (!draft) {
      return;
    }
    const updatedMs = Date.parse(draft.updatedAt);
    const expiryMs = Number.isNaN(updatedMs) ? 0 : updatedMs + DRAFT_TTL_MS;
    if (Date.now() >= expiryMs) {
      await this.ctx.storage.delete(UserState.DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(expiryMs);
    }
  }
}

/**
 * Resolves the signed-in user's `UserState` Durable Object stub strictly from
 * the verified `TenantContext` (`org:<orgId>:user:<userId>`), never from tool input.
 */
export function getUserStateStub(
  env: Env,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = tenantObjectName(ctx);
  const id = env.USER_STATE.idFromName(objectName);
  return env.USER_STATE.get(id);
}

/**
 * Formats a recoverable MCP tool error when a user exceeds the per-minute
 * write-tool rate limit, telling the model when to retry and not to retry early.
 */
export function formatRateLimitError(
  result: RateLimitCheckResult,
  toolName: string,
): string {
  return (
    `Per-user write rate limit exceeded for "${toolName}": ` +
    `you have used ${result.used}/${result.limit} write calls in the last 60 seconds. ` +
    `Do not retry immediately—retrying sooner will fail. ` +
    `Wait ${result.retryAfterSeconds} second(s) and try again after ${result.resetAt}.`
  );
}
