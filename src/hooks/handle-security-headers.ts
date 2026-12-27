/**
 * @file src/hooks/handle-security-headers.ts
 * @description
 * Hardened security headers utility (CORS + CSP + isolation headers).
 *
 * ### Features:
 * - CSP (page vs API vs GraphQL playground)
 * - CORS allowlist via getCorsHeaders (never reflect Origin blindly)
 * - COOP/COEP/CORP for API isolation
 * - Permissions-Policy lockdown
 * - deduplicated Vary header (case-insensitive token merge)
 *
 * The `applyAllSecurityHeaders()` utility is called inline from
 * `handleTurboPipeline`, `handleTurboGet`, the rate-limit 429 path, and the
 * top-level error guard in hooks.server.ts. There is intentionally no standalone
 * Handle — the header set is always merged onto the already-produced response.
 */

import { getCorsHeaders } from "@utils/security/cors-utils";
import { API_CONTENT_SECURITY_POLICY } from "@utils/security/constants";

const PERMISSIONS_POLICY = [
  "geolocation=()",
  "microphone=()",
  "camera=()",
  "display-capture=()",
  "clipboard-read=()",
  "clipboard-write=(self)",
  "web-share=(self)",
].join(", ");

// 🚀 PRE-COMPILED DEDUPLICATED STATIC HEADERS
// Merged at module initialization to eliminate multiple nested loops and redundant .set() calls per request.
const PRECOMPILED_API_STATIC_HEADERS: readonly [string, string][] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["X-XSS-Protection", "1; mode=block"],
  ["X-DNS-Prefetch-Control", "off"],
  ["X-Permitted-Cross-Domain-Policies", "none"],
  ["Permissions-Policy", PERMISSIONS_POLICY],
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
];

const PRECOMPILED_PAGE_STATIC_HEADERS: readonly [string, string][] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Embedder-Policy", "require-corp"],
  ["X-XSS-Protection", "1; mode=block"],
  ["X-DNS-Prefetch-Control", "off"],
  ["X-Permitted-Cross-Domain-Policies", "none"],
  ["Permissions-Policy", PERMISSIONS_POLICY],
  ["X-AEO-Enabled", "true"],
];

/**
 * The email preview page renders arbitrary transactional-email HTML inside a
 * sandboxed `srcdoc` iframe (opaque origin). Under `require-corp` every embedded
 * image/font without a CORP header is blocked — including the CMS logo — so the
 * preview could not show what recipients receive. `credentialless` keeps the
 * page cross-origin isolated from credentialed reads while letting those no-cors
 * asset requests through, the same policy the media routes already use. Scoped
 * to this route: COEP stays `require-corp` everywhere else.
 */
function isEmailPreviewRoute(pathname: string): boolean {
  return pathname === "/email-previews" || pathname.startsWith("/email-previews/");
}

/**
 * Static assets that must stay readable from a sandboxed (opaque-origin)
 * document even when the embedding page enforces `COEP: require-corp`.
 * Currently only the logo the email templates embed — never the whole tree.
 */
const CROSS_ORIGIN_STATIC_ASSETS: ReadonlySet<string> = new Set(["/SveltyCMS.png"]);

/**
 * Isolation header for static assets served by the pipeline's static fast path
 * (which skips `applyAllSecurityHeaders`). No-op unless the asset is allowlisted.
 */
export function applyStaticAssetHeaders(headers: Headers, pathname: string): void {
  if (!CROSS_ORIGIN_STATIC_ASSETS.has(pathname)) return;
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
}

const GRAPHQL_PLAYGROUND_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net",
  "img-src 'self' data: blob: https://cdn.jsdelivr.net",
  "connect-src 'self' https://cdn.jsdelivr.net",
  "frame-src 'none'",
].join("; ");

const GRAPHQL_PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/**
 * Appends a `Vary` token only when the exact token (case-insensitive) is not
 * already present, preventing duplicates like `Vary: Origin, Origin` when a
 * downstream layer already added the same token.
 */
function addVaryHeader(headers: Headers, value: string): void {
  const current = headers.get("Vary");
  if (!current) {
    headers.set("Vary", value);
    return;
  }
  if (current === value || current.includes(value)) {
    return;
  }
  const target = value.toLowerCase();
  if (current.toLowerCase().includes(target)) {
    return;
  }
  headers.set("Vary", `${current}, ${value}`);
}

const CORS_HEADERS_PAIR_CACHE = new WeakMap<Record<string, string>, readonly [string, string][]>();

function getCorsHeaderPairs(origin: string | null): readonly [string, string][] {
  const corsHeaders = getCorsHeaders(origin, true);
  if (!corsHeaders) return [];
  let pairs = CORS_HEADERS_PAIR_CACHE.get(corsHeaders);
  if (!pairs) {
    const built: [string, string][] = [];
    for (const name of Object.keys(corsHeaders)) {
      const value = corsHeaders[name];
      if (value !== undefined) built.push([name, value]);
    }
    CORS_HEADERS_PAIR_CACHE.set(corsHeaders, built);
    pairs = built;
  }
  return pairs;
}

/**
 * Normalize a cross-origin preview ancestor to a bare http(s) origin. Returns
 * `null` for malformed values so the header helper fails closed.
 */
function normalizeFrameAncestorOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveFramePolicy(
  allowPreviewFrame: boolean | string,
): { source: string; crossOrigin: boolean } | null {
  if (allowPreviewFrame === true) {
    return { source: "'self'", crossOrigin: false };
  }
  if (typeof allowPreviewFrame !== "string") return null;
  const ancestor = normalizeFrameAncestorOrigin(allowPreviewFrame);
  return ancestor ? { source: ancestor, crossOrigin: true } : null;
}

function withFrameAncestorsDirective(csp: string | null, source: string): string {
  const directive = `frame-ancestors ${source}`;
  if (!csp) return directive;
  if (/frame-ancestors\s+[^;]+/i.test(csp)) {
    return csp.replace(/frame-ancestors\s+[^;]+/i, directive);
  }
  return `${csp}; ${directive}`;
}

/**
 * Apply a signed Live Preview framing policy to an existing response.
 *
 * `true` allows the same origin (X-Frame-Options: SAMEORIGIN); a bare http(s)
 * origin string allows that exact CMS editor origin via CSP frame-ancestors —
 * X-Frame-Options cannot express a cross-origin allowlist and is removed so it
 * does not block the signed parent.
 */
export function applyPreviewFrameHeaders(
  headers: Headers,
  allowPreviewFrame: boolean | string = false,
): void {
  const policy = resolveFramePolicy(allowPreviewFrame);
  if (!policy) return;
  if (policy.crossOrigin) {
    headers.delete("X-Frame-Options");
  } else {
    headers.set("X-Frame-Options", "SAMEORIGIN");
  }
  headers.set(
    "Content-Security-Policy",
    withFrameAncestorsDirective(headers.get("Content-Security-Policy"), policy.source),
  );
}

export function applyAllSecurityHeaders(
  headers: Headers,
  isHttps: boolean,
  origin: string | null,
  pathname: string,
  allowPreviewFrame: boolean | string = false,
) {
  const isApi = pathname.startsWith("/api/");
  const isPageRoute = !isApi;
  const svelteKitCsp = isPageRoute ? headers.get("Content-Security-Policy") : null;
  const framePolicy = isPageRoute ? resolveFramePolicy(allowPreviewFrame) : null;

  // Stack fingerprinting: drop framework/runtime banners inherited from an
  // upstream proxy or adapter. The nginx/Passenger layer is handled in docs
  // (server_tokens off, proxy_hide_header X-Powered-By).
  headers.delete("X-Powered-By");
  headers.delete("Server");

  const staticPairs = isApi ? PRECOMPILED_API_STATIC_HEADERS : PRECOMPILED_PAGE_STATIC_HEADERS;
  for (let i = 0; i < staticPairs.length; i++) {
    const pair = staticPairs[i];
    headers.set(pair[0], pair[1]);
  }

  // Signed Live Preview requests may be framed by the CMS editor origin that
  // minted the token (same-origin or an explicit cross-origin ancestor).
  if (framePolicy) {
    if (framePolicy.crossOrigin) {
      headers.delete("X-Frame-Options");
    } else {
      headers.set("X-Frame-Options", "SAMEORIGIN");
    }
  }

  // Email previews embed arbitrary template assets in a sandboxed iframe — see
  // `isEmailPreviewRoute()`. Applied after the static table so it wins.
  if (isPageRoute && isEmailPreviewRoute(pathname)) {
    headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  }

  if (isHttps) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  }

  if (isApi) {
    // Cross-Origin Isolation: use credentialless for media routes to avoid third-party asset breakage
    if (pathname.startsWith("/api/media/") || pathname.includes("/mediagallery")) {
      headers.set("Cross-Origin-Embedder-Policy", "credentialless");
    } else {
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    }

    const corsPairs = getCorsHeaderPairs(origin);
    for (let i = 0; i < corsPairs.length; i++) {
      const pair = corsPairs[i];
      headers.set(pair[0], pair[1]);
    }
    addVaryHeader(headers, "Origin");
  }

  if (pathname.startsWith("/api/graphql")) {
    const isProduction = process.env.NODE_ENV === "production";
    const allowPlayground = !isProduction && process.env.ALLOW_GRAPHQL_PLAYGROUND !== "false";
    if (allowPlayground) {
      headers.set("Content-Security-Policy", GRAPHQL_PLAYGROUND_CSP);
      headers.set("Cross-Origin-Embedder-Policy", "unsafe-none");
    } else {
      headers.set("Content-Security-Policy", GRAPHQL_PROD_CSP);
    }
  } else if (isApi) {
    // Allow explicit text/html API responses (e.g., SAML SLO auto-submit form or
    // HTML 429 rate-limit page) to retain their nonced document CSP instead of
    // overwriting it with API_CONTENT_SECURITY_POLICY (which drops nonces).
    const existingCsp = headers.get("Content-Security-Policy");
    const contentType = headers.get("Content-Type")?.toLowerCase() ?? "";
    if (!(existingCsp && contentType.includes("text/html"))) {
      headers.set("Content-Security-Policy", API_CONTENT_SECURITY_POLICY);
    }
  } else if (isPageRoute && framePolicy) {
    headers.set(
      "Content-Security-Policy",
      withFrameAncestorsDirective(svelteKitCsp, framePolicy.source),
    );
  } else if (svelteKitCsp) {
    headers.set("Content-Security-Policy", svelteKitCsp);
  }
}
