import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * HTTP redirect status codes that CIMD metadata fetches MUST refuse.
 * Better Auth's CIMD plugin revalidates cached documents with `If-None-Match`,
 * so `304 Not Modified` is NOT a redirect and MUST be allowed through.
 */
export const REFUSED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Creates a Cloudflare Workers-compatible fetcher for OAuth Client ID Metadata
 * Documents (`@better-auth/cimd`).
 */
export function createSafeCimdFetch(
  underlyingFetch: typeof fetch = fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const request = new Request(input, init);
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw new TypeError("CIMD metadata URL is not a valid absolute URL");
    }

    if (url.protocol !== "https:") {
      throw new TypeError("CIMD metadata fetch requires an HTTPS URL");
    }

    if (url.username || url.password) {
      throw new TypeError("CIMD metadata URL must not contain credentials");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError("CIMD metadata fetch supports only GET and HEAD");
    }

    if (!isPublicRoutableHost(url.hostname)) {
      throw new TypeError(
        "CIMD metadata hostname must be a public-routable address",
      );
    }

    const signal = init?.signal ?? request.signal;
    signal?.throwIfAborted();

    const response = await underlyingFetch(url.toString(), {
      method: request.method,
      headers: request.headers,
      redirect: "manual",
      signal,
    });

    if (response.redirected) {
      await response.body?.cancel();
      throw new TypeError("CIMD metadata fetch must not follow redirects");
    }

    // Allow 304 Not Modified through for If-None-Match cache revalidation.
    if (response.status === 304) {
      await response.body?.cancel();
      return new Response(null, {
        status: 304,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    // Refuse 301, 302, 303, 307, 308 (and any other 3xx status).
    if (
      REFUSED_REDIRECT_STATUSES.has(response.status) ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel();
      throw new TypeError(
        `CIMD metadata fetch refuses HTTP redirect status ${response.status}`,
      );
    }

    return response;
  };
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch =
  createSafeCimdFetch();
