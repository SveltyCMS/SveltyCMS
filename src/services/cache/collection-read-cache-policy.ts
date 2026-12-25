/**
 * @file src/services/cache/collection-read-cache-policy.ts
 * @description Response `Cache-Control` policy for collection reads served by the
 * warm read lane (and the dispatcher's anonymous turbo entries they share).
 *
 * A lane response is built from `serveTurboCacheEntry`, whose shared header
 * template is `private, must-revalidate`. That is the correct default for a
 * credentialed caller, but a pure anonymous published read is a public
 * document: a shared cache (CDN) may store it and revalidate it in the
 * background. This module is the single place that decides which of the two
 * policies a lane response carries, so the read lane, the dispatcher entries it
 * consumes, and the tests cannot drift.
 *
 * Features:
 * - `applyAnonymousPublicReadPolicy()` — public, CDN-shareable policy for a
 *   cookie-less anonymous published read (200 or 304)
 * - `PRIVATE_READ_CACHE_CONTROL` — the credentialed policy, unchanged
 * - Vary rewrite: a public body must not vary on `Cookie` (that would make every
 *   shared cache miss); `Accept-Encoding` is kept and `Origin` survives when the
 *   security-header layer added it for CORS
 * - Idempotent and response-shape agnostic (works on a real `Response` and on the
 *   fast-lane header façade)
 */

/**
 * Public read policy for anonymous published collection reads.
 *
 * `s-maxage` bounds how long a shared cache serves without revalidating; the
 * stale-while-revalidate window lets it serve the superseded bytes while the
 * background revalidation runs (the same read-after-write contract the server
 * cache uses). `max-age=0` keeps a browser from heuristically caching content
 * that a write can change immediately.
 */
export const PUBLIC_READ_CACHE_CONTROL =
  "public, max-age=0, s-maxage=60, stale-while-revalidate=300";

/** Credentialed callers never share a cached body. */
export const PRIVATE_READ_CACHE_CONTROL = "private, must-revalidate";

/**
 * Rewrite `Vary` for a shared cache: drop `Cookie`, keep every other token
 * (notably `Origin` when CORS applied it), and ensure `Accept-Encoding` is
 * present because the lane stores negotiated compression variants.
 */
function setPublicVary(headers: Headers): void {
  const current = headers.get("Vary");
  const tokens: string[] = [];
  if (current) {
    for (const raw of current.split(",")) {
      const token = raw.trim();
      if (!token) continue;
      const lower = token.toLowerCase();
      // A public body is identical for every caller, so `Cookie` must not
      // fragment a shared cache. Everything else is preserved.
      if (lower === "cookie") continue;
      if (!tokens.some((existing) => existing.toLowerCase() === lower)) tokens.push(token);
    }
  }
  if (!tokens.some((token) => token.toLowerCase() === "accept-encoding")) {
    tokens.push("Accept-Encoding");
  }
  headers.set("Vary", tokens.join(", "));
}

/**
 * Apply the public read policy to an anonymous published lane response.
 *
 * Only 200 and 304 are cacheable: an error or a bodyless redirect keeps the
 * template policy. Safe to call twice (a repeated call writes the same values).
 */
export function applyAnonymousPublicReadPolicy(response: Response): void {
  if (response.status !== 200 && response.status !== 304) return;
  const headers = response.headers;
  headers.set("Cache-Control", PUBLIC_READ_CACHE_CONTROL);
  setPublicVary(headers);
}
