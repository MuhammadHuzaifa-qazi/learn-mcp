import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { renderConsentPage, renderLoginPage } from "./auth-pages";
import {
  createAuth,
  resolveBaseOrigin,
  resolveCallerContext,
  type CallerContext,
} from "./auth";
import { createServer } from "./server";

/**
 * Carries the verified per-request `CallerContext` into the module-level
 * `createMcpHandler` factory without storing any caller or business data in
 * shared Worker memory.
 */
const callerStorage = new AsyncLocalStorage<CallerContext>();

/**
 * Single module-level stateless MCP handler (per `AGENTS.md`).
 *
 * Every request builds a fresh `McpServer` bound to that request's verified
 * `CallerContext` (`userId`, `orgId`, and live D1 `role`).
 */
export const mcpHandler = createMcpHandler(
  () => {
    const caller = callerStorage.getStore();
    if (!caller) {
      throw new Error("Refusing to create MCP server without a verified caller.");
    }
    return createServer(env, caller);
  },
  {
    route: "/mcp",
  },
);

/**
 * Cross-origin headers for public OAuth discovery/token endpoints and `/mcp`
 * (which authenticate via `Authorization: Bearer`, never cookies).
 * `Access-Control-Allow-Credentials` is intentionally omitted so browsers
 * never send session cookies cross-origin.
 */
const PUBLIC_OAUTH_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, HEAD, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, DPoP, If-None-Match, If-Modified-Since",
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

    // 2. Self-contained HTML login and consent pages for OAuth browser flows.
    if (pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }
    if (pathname === "/consent" && request.method === "GET") {
      return renderConsentPage();
    }

    // 3. Protected `/mcp` endpoint:
    //    - Verifies JWT signature, issuer, `azp`, expiry, and RFC 8707 audience (`<origin>/mcp`).
    //    - Returns 401 + RFC 9728 `WWW-Authenticate` discovery header when missing/invalid.
    //    - Re-checks company membership and current role in D1 on every request.
    if (pathname === "/mcp") {
      const auth = createAuth(workerEnv, request.url);
      const baseOrigin = resolveBaseOrigin(workerEnv, request.url);
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, accessTokenClaims) => {
          const caller = await resolveCallerContext(
            workerEnv.DB,
            accessTokenClaims,
          );
          if (!caller) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message:
                    "Forbidden: your account is not an active member of the company bound to this token.",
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

          return callerStorage.run(caller, () =>
            mcpHandler(authedRequest, workerEnv, ctx),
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
        "learn-mcp-step-06 is running. Connect an OAuth-capable MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
