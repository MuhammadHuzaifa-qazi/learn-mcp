import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import {
  renderAcceptInvitationPage,
  renderConsentPage,
  renderLoginPage,
} from "./auth-pages";
import {
  createAuth,
  resolveBaseOrigin,
  type AuthInstance,
} from "./auth";
import { acceptCompanyInvitation } from "./company-lifecycle";
import { createServer } from "./server";
export { UserState } from "./user-state";
export { BillingUsage } from "./billing-usage";
export { GenerateSalesReportWorkflow } from "./sales-report-workflow";
import {
  handleOrderImportQueueBatch,
  type OrderImportBatchMessage,
} from "./order-imports";
import {
  findForbiddenTenantInputKey,
  normalizeCompanyRole,
  resolveTenantContext,
  type TenantContext,
} from "./tenant";
import { handleTasksRequest } from "./tasks";
import { handleEventsRequest, handleEventQueueBatch, type EventQueueMessage } from "./events";
import { assertTokenClaims, recordAuditEvent, SecurityViolation } from "./security";
import { observeMcpRequest, startSpan } from "./observability";
import { BillingLimitError, handleStripeWebhook, reserveToolUsage } from "./billing";

interface RequestMcpScope {
  ctx: TenantContext;
  auth: AuthInstance;
  requestUrl: string;
}

/**
 * Carries the verified per-request `TenantContext` into the module-level
 * `createMcpHandler` factory without keeping any state in Worker memory between requests.
 */
const requestScopeStorage = new AsyncLocalStorage<RequestMcpScope>();

export const mcpHandler = createMcpHandler(
  () => {
    const scope = requestScopeStorage.getStore();
    if (!scope) {
      throw new Error(
        "Refusing to create MCP server without a verified TenantContext.",
      );
    }
    return createServer(env, scope.ctx, {
      auth: scope.auth,
      requestUrl: scope.requestUrl,
    });
  },
  {
    route: "/mcp",
  },
);

const PUBLIC_OAUTH_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, HEAD, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, DPoP, If-None-Match, If-Modified-Since",
  "access-control-expose-headers": "WWW-Authenticate, MCP-Protocol-Version",
  "access-control-max-age": "86400",
};

function withHeaders(
  response: Response,
  extraHeaders: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/api/auth/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register" ||
    pathname === "/api/auth/oauth2/revoke" ||
    pathname === "/api/auth/oauth2/introspect" ||
    pathname === "/api/auth/oauth2/userinfo"
  );
}

/**
 * Inspects JSON-RPC `tools/call` and `prompts/get` requests for any attempt to
 * pass a company or user ID (`org_id`, `orgId`, `user_id`, `userId`, etc.) in
 * arguments before dispatching to the MCP server.
 */
async function checkForbiddenTenantOverrideInJsonRpc(
  request: Request,
): Promise<Response | null> {
  if (request.method !== "POST") {
    return null;
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = await request.clone().json();
  } catch {
    return null;
  }

  const messages = Array.isArray(parsed) ? parsed : [parsed];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") {
      continue;
    }
    const rpc = msg as {
      id?: string | number | null;
      method?: string;
      params?: { arguments?: unknown; uri?: string };
    };
    if (rpc.method === "tools/call" || rpc.method === "prompts/get") {
      const forbiddenKey = findForbiddenTenantInputKey(rpc.params?.arguments);
      if (forbiddenKey) {
        const message =
          `Forbidden input parameter "${forbiddenKey}": company and user identity come exclusively ` +
          `from the verified OAuth token, never from tool or prompt arguments.`;
        if (rpc.method === "tools/call") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              result: {
                isError: true,
                content: [{ type: "text", text: message }],
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "cache-control": "private, no-store",
              },
            },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            error: {
              code: -32602,
              message,
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": "private, no-store",
            },
          },
        );
      }
    }
  }

  return null;
}

export default {
  async fetch(request, workerEnv, ctx): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/billing/webhook" && request.method === "POST") {
      return handleStripeWebhook(workerEnv, request);
    }

    // 1. CORS preflight for `/mcp` and public OAuth discovery/token endpoints.
    if (
      request.method === "OPTIONS" &&
      (pathname === "/mcp" || isPublicOAuthPath(pathname))
    ) {
      return new Response(null, {
        status: 204,
        headers: PUBLIC_OAUTH_CORS_HEADERS,
      });
    }

    // 2. Self-contained HTML pages for OAuth sign-in, company selection (`/consent`),
    //    and signed-in invitation acceptance (`/accept-invitation`).
    if (pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }
    if (pathname === "/consent" && request.method === "GET") {
      return renderConsentPage();
    }
    if (pathname === "/accept-invitation" && request.method === "GET") {
      return renderAcceptInvitationPage();
    }

    // 2b. Session-authenticated helper for `/consent` company picker (returns only
    //     active companies with tier + live role so closed companies never appear).
    if (pathname === "/api/tenant/my-companies" && request.method === "GET") {
      const auth = createAuth(workerEnv, request.url);
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) {
        return new Response(JSON.stringify({ companies: [] }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "cache-control": "private, no-store",
          },
        });
      }

      const rows = await workerEnv.DB.prepare(
        `SELECT
           o."id" AS id,
           o."name" AS name,
           o."slug" AS slug,
           m."role" AS role,
           COALESCE(t."tier", 'shared') AS tier
         FROM "member" m
         INNER JOIN "organization" o ON o."id" = m."organizationId"
         LEFT JOIN "tenants" t ON t."org_id" = o."id"
         WHERE m."userId" = ?
           AND COALESCE(t."status", 'active') = 'active'
         ORDER BY m."createdAt" ASC`,
      )
        .bind(session.user.id)
        .all<{
          id: string;
          name: string;
          slug: string;
          role: string;
          tier: string;
        }>();

      return new Response(
        JSON.stringify({
          companies: (rows.results ?? []).map((r) => ({
            id: r.id,
            name: r.name,
            slug: r.slug,
            role: normalizeCompanyRole(r.role),
            tier: r.tier === "enterprise" ? "enterprise" : "shared",
          })),
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "private, no-store",
          },
        },
      );
    }

    // 2c. Signed-in `POST /accept-invitation` endpoint (enforces same-origin session
    //     + exact verified email match).
    if (pathname === "/accept-invitation" && request.method === "POST") {
      const baseOrigin = resolveBaseOrigin(workerEnv, request.url);
      const originHeader = request.headers.get("origin");
      if (originHeader && originHeader !== baseOrigin) {
        return new Response(
          JSON.stringify({ message: "Cross-origin invitation acceptance refused." }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
            },
          },
        );
      }

      const auth = createAuth(workerEnv, request.url);
      const session = await auth.api.getSession({ headers: request.headers });
      const body = (await request.json().catch(() => ({}))) as {
        invitationId?: unknown;
      };
      const invitationId =
        typeof body.invitationId === "string"
          ? body.invitationId
          : (url.searchParams.get("id") ?? "");

      const outcome = await acceptCompanyInvitation(
        auth,
        workerEnv.DB,
        session?.user ?? null,
        invitationId,
      );

      return new Response(JSON.stringify(outcome), {
        status: outcome.status,
        headers: {
          "content-type": "application/json",
          "cache-control": "private, no-store",
        },
      });
    }

    // 3. Protected `/mcp` endpoint:
    //    - Verifies JWT signature, issuer, `azp`, expiry, and RFC 8707 audience (`<origin>/mcp`).
    //    - Resolves `{ orgId, userId, role, tier }` once per request in `resolveTenantContext`,
    //      re-checking D1 membership, role, and active tenant status on every call.
    if (pathname === "/mcp") {
      const auth = createAuth(workerEnv, request.url);
      const baseOrigin = resolveBaseOrigin(workerEnv, request.url);
      const requestId =
        request.headers.get("cf-ray")?.trim() || crypto.randomUUID();
      const requestStarted = performance.now();
      const requestTrace = startSpan("mcp.request", requestId, { method: request.method });

      let verifiedTenant: TenantContext | null = null;
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, accessTokenClaims) => {
          try {
            assertTokenClaims(accessTokenClaims, baseOrigin, `${baseOrigin}/mcp`);
          } catch (error) {
            const message = error instanceof SecurityViolation ? error.message : "Unauthorized: token claims are invalid.";
            return new Response(JSON.stringify({ error: message }), {
              status: 401,
              headers: { "content-type": "application/json", "cache-control": "private, no-store", "www-authenticate": `Bearer error="invalid_token", resource="${baseOrigin}/mcp"` },
            });
          }

          const tenantCtx = await resolveTenantContext(
            workerEnv.DB,
            accessTokenClaims,
            requestId,
          );
          if (!tenantCtx) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message:
                    "Forbidden: your account is no longer an active member of the company bound to this token (or the company has been closed).",
                },
                id: null,
              }),
              {
                status: 403,
                headers: {
                  "content-type": "application/json",
                  "cache-control": "private, no-store",
                },
              },
            );
          }

          verifiedTenant = tenantCtx;

          const forbiddenResponse =
            await checkForbiddenTenantOverrideInJsonRpc(authedRequest);
          if (forbiddenResponse) {
            return forbiddenResponse;
          }

          const rpcBody = await authedRequest.clone().json().catch(() => null) as {
            method?: unknown;
            id?: string | number | null;
          } | null;
          if (rpcBody?.method === "tools/call") {
            try {
              await reserveToolUsage(workerEnv, tenantCtx);
            } catch (error) {
              if (error instanceof BillingLimitError) {
                return new Response(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpcBody.id ?? null,
                  result: {
                    isError: true,
                    content: [{ type: "text", text: error.message }],
                    structuredContent: error.snapshot,
                  },
                }), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "cache-control": "private, no-store",
                  },
                });
              }
              throw error;
            }
          }

          const taskResponse = await handleTasksRequest(
            authedRequest,
            workerEnv,
            tenantCtx,
          );
          if (taskResponse) {
            return withHeaders(taskResponse, {
              ...PUBLIC_OAUTH_CORS_HEADERS,
              "cache-control": "private, no-store",
            });
          }

          const eventResponse = await handleEventsRequest(
            authedRequest,
            workerEnv,
            tenantCtx,
          );
          if (eventResponse) {
            return withHeaders(eventResponse, {
              ...PUBLIC_OAUTH_CORS_HEADERS,
              "cache-control": "private, no-store",
            });
          }

          return requestScopeStorage.run(
            {
              ctx: tenantCtx,
              auth,
              requestUrl: authedRequest.url,
            },
            () => mcpHandler(authedRequest, workerEnv, ctx),
          );
        },
        {
          resource: `${baseOrigin}/mcp`,
          challengeScopes: [
            "openid",
            "profile",
            "email",
            "offline_access",
            "mcp:access",
          ],
        },
      );

      const mcpResponse = await protectedMcp(request);

      const requestBody = await request.clone().json().catch(() => null) as { method?: unknown; params?: { name?: unknown } } | null;
      const logTenant = verifiedTenant as TenantContext | null;
      observeMcpRequest({
        requestId,
        method: typeof requestBody?.method === "string" ? requestBody.method : request.method,
        tool: typeof requestBody?.params?.name === "string" ? requestBody.params.name : undefined,
        orgId: logTenant?.orgId,
        userId: logTenant?.userId,
        status: mcpResponse.status,
        durationMs: Math.round((performance.now() - requestStarted) * 100) / 100,
      });
      requestTrace.end(mcpResponse.status >= 400 ? "error" : "ok", { status: mcpResponse.status });

      const auditBody = requestBody;
      if (verifiedTenant && auditBody?.method === "tools/call" && typeof auditBody.params?.name === "string") {
        const outcome = mcpResponse.status >= 400 ? "failed" : "succeeded";
        await recordAuditEvent(workerEnv.DB, verifiedTenant, auditBody.params.name, outcome).catch(() => undefined);
      }

      return withHeaders(mcpResponse, {
        ...PUBLIC_OAUTH_CORS_HEADERS,
        "cache-control": "private, no-store",
      });
    }

    // 4. OAuth discovery (`/.well-known/*`) and Better Auth endpoints (`/api/auth/*`).
    if (
      pathname.startsWith("/.well-known/") ||
      pathname.startsWith("/api/auth/")
    ) {
      const auth = createAuth(workerEnv, request.url);
      const effectiveRequest =
        pathname === "/.well-known/oauth-authorization-server"
          ? new Request(
              new URL(
                "/.well-known/oauth-authorization-server/api/auth",
                url.origin,
              ),
              request,
            )
          : pathname === "/.well-known/openid-configuration"
            ? new Request(
                new URL(
                  "/api/auth/.well-known/openid-configuration",
                  url.origin,
                ),
                request,
              )
            : request;

      const authResponse = await auth.handler(effectiveRequest);
      if (isPublicOAuthPath(pathname)) {
        return withHeaders(authResponse, PUBLIC_OAUTH_CORS_HEADERS);
      }
      return authResponse;
    }

    // 5. Health / landing response.
    if (pathname === "/") {
      return new Response(
        "learn-mcp-step-20 is running. Connect an OAuth-capable MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },

  async queue(batch, workerEnv): Promise<void> {
    const first = batch.messages[0]?.body as { eventName?: unknown } | undefined;
    if (typeof first?.eventName === "string") {
      await handleEventQueueBatch(batch as MessageBatch<EventQueueMessage>, workerEnv);
    } else {
      await handleOrderImportQueueBatch(
        batch as MessageBatch<OrderImportBatchMessage>,
        workerEnv,
      );
    }
  },
} satisfies ExportedHandler<Env>;


