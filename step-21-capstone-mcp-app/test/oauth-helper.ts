import { exports } from "cloudflare:workers";
import { expect } from "vitest";

interface ConnectedSession {
  accessToken: string;
  userId: string;
  orgId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const codeVerifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  return {
    codeVerifier,
    codeChallenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const rawList =
    setCookies.length > 0
      ? setCookies
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  return rawList
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

function mergeCookies(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const source of [existing, incoming]) {
    if (!source) continue;
    for (const pair of source.split(";")) {
      const trimmed = pair.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed);
    }
  }
  return Array.from(map.values()).join("; ");
}

function decodeJwtPayload(jwtToken: string): Record<string, unknown> {
  const parts = jwtToken.split(".");
  const raw = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
  const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

export async function authorizeUser(options: {
  name: string;
  email: string;
  password: string;
}): Promise<ConnectedSession> {
  const redirectUri = "http://127.0.0.1:54321/oauth/callback";
  const registerRes = await exports.default!.fetch(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "Stockroom Inventory test client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(registerRes.status).toBe(201);
  const { client_id: clientId } = (await registerRes.json()) as {
    client_id: string;
  };

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:access");
  authorizeUrl.searchParams.set("state", "inventory_test_state");
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authorizeRes = await exports.default!.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: { host: "localhost" },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  let cookieHeader = extractCookieHeader(authorizeRes);
  const loginRedirect = new URL(
    authorizeRes.headers.get("location")!,
    "http://localhost",
  );

  const signRes = await exports.default!.fetch(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        name: options.name,
        email: options.email,
        password: options.password,
        oauth_query: loginRedirect.search.slice(1),
      }),
    }),
  );
  expect(signRes.status).toBe(200);
  cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(signRes));
  const signJson = (await signRes.json()) as { url?: string };
  let nextUrl = signJson.url
    ? new URL(signJson.url, "http://localhost")
    : authorizeUrl;

  if (!nextUrl.pathname.startsWith("/consent")) {
    const stepRes = await exports.default!.fetch(
      new Request(nextUrl.toString(), {
        method: "GET",
        headers: { host: "localhost", cookie: cookieHeader },
        redirect: "manual",
      }),
    );
    cookieHeader = mergeCookies(cookieHeader, extractCookieHeader(stepRes));
    if (stepRes.headers.get("location")) {
      nextUrl = new URL(stepRes.headers.get("location")!, "http://localhost");
    }
  }

  let callbackLocation = "";
  if (nextUrl.pathname.startsWith("/consent")) {
    const consentQuery = nextUrl.search.slice(1);
    const consentRes = await exports.default!.fetch(
      new Request("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: cookieHeader,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: consentQuery,
        }),
      }),
    );
    expect(consentRes.status).toBe(200);
    const consentBody = (await consentRes.json()) as {
      redirect_uri?: string;
      url?: string;
    };
    callbackLocation = consentBody.redirect_uri ?? consentBody.url ?? "";
  } else {
    callbackLocation = nextUrl.toString();
  }

  const cbUrl = new URL(callbackLocation);
  const code = cbUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code: code!,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    resource: "http://localhost/mcp",
  });

  const tokenRes = await exports.default!.fetch(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: tokenForm.toString(),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenJson.access_token);
  return {
    accessToken: tokenJson.access_token,
    userId: String(claims.sub ?? ""),
    orgId: String(claims.org_id ?? ""),
  };
}

async function parseJsonRpcResponse(res: Response): Promise<{
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}> {
  const ct = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    return JSON.parse(last!) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }
  return JSON.parse(raw) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

export async function sendMcpRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const protocol = "2026-07-28";
  const name = params.name ?? params.uri;
  const res = await exports.default!.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "mcp-protocol-version": protocol,
        "mcp-method": method,
        ...(typeof name === "string" ? { "mcp-name": name } : {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocol,
            "io.modelcontextprotocol/clientCapabilities": {},
            ...(params._meta as Record<string, unknown> | undefined),
          },
        },
      }),
    }),
  );
  expect(res.status, res.status === 200 ? undefined : await res.clone().text()).toBe(200);
  return parseJsonRpcResponse(res);
}
