import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  renderConsentPage,
  renderLoginPage,
} from "./auth-pages";
import {
  createAuth,
  resolveBaseOrigin,
} from "./auth";
import { createServer } from "./server";
export { InventoryDraft } from "./drafts";
import {
  findForbiddenTenantInputKey,
  normalizeCompanyRole,
  resolveTenantContext,
  type TenantContext,
} from "./tenant";
import { assertTokenClaims, SecurityViolation } from "./security";
import { observeMcpRequest, startSpan } from "./observability";

/**
 * Carries the verified per-request `TenantContext` into the module-level
 * `createMcpHandler` factory without keeping any state in Worker memory between requests.
 */
const requestScopeStorage = new AsyncLocalStorage<{
  tenant: TenantContext;
  formElicitation: boolean;
}>();
const capabilitySchema = z.object({
  params: z.object({
    _meta: z.object({
      "io.modelcontextprotocol/clientCapabilities": z.object({
        elicitation: z.record(z.string(), z.unknown()),
      }),
    }),
  }),
});

export const mcpHandler = createMcpHandler(
  () => {
    const scope = requestScopeStorage.getStore();
    if (!scope) {
      throw new Error(
        "Refusing to create MCP server without a verified TenantContext.",
      );
    }
    return createServer(env, scope.tenant, scope.formElicitation);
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

    // 2. Self-contained pages for OAuth sign-in and company selection.
    if (pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }
    if (pathname === "/consent" && request.method === "GET") {
      return renderConsentPage();
    }
    // The consent screen lists the signed-in user's active companies and roles.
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
           m."role" AS role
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
          role: string;
        }>();

      return new Response(
        JSON.stringify({
          companies: (rows.results ?? []).map((r) => ({
            id: r.id,
            name: r.name,
            role: normalizeCompanyRole(r.role) === "admin" ? "manager" : "staff",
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

    // 3. Protected `/mcp` endpoint:
    //    - Verifies JWT signature, issuer, `azp`, expiry, and RFC 8707 audience (`<origin>/mcp`).
    //    - Resolves company, user, and role once per request in `resolveTenantContext`,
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

          const capabilities = capabilitySchema.safeParse(await authedRequest.clone().json().catch(() => null));
          const elicitation = capabilities.data?.params._meta["io.modelcontextprotocol/clientCapabilities"].elicitation;
          const formElicitation = authedRequest.headers.get("mcp-protocol-version") === "2026-07-28" &&
            Boolean(elicitation && ("form" in elicitation || Object.keys(elicitation).length === 0));
          return requestScopeStorage.run({ tenant: tenantCtx, formElicitation },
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
        "Stockroom Inventory is running. Connect an OAuth-capable MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
