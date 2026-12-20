/**
 * @file src/hooks/handle-request-classifier.ts
 * @description
 * Ultra-Fast O(1) Environment-Aware Request Classifier for SveltyCMS.
 * Categorizes incoming HTTP requests into dedicated operational lanes:
 *
 * 1. FAST_STATIC: Static assets, favicon, robots.txt, sitemap.xml.
 * 2. HEALTH: Health check endpoints (/health, /api/system/health).
 * 3. HYPER_TURBO: Warm session GET/HEAD requests on cacheable API prefixes.
 * 4. API_READ: Public & authenticated GET/HEAD/OPTIONS API endpoints.
 * 5. API_WRITE: POST/PUT/PATCH/DELETE API endpoints (full CSRF & RBAC).
 * 6. APP_SSR: Admin application page rendering under /(app).
 * 7. BOOTSTRAP: Initial setup and authentication pages (/setup, /login).
 *
 * ### Features:
 * - exact cookie-name boundary matching (`(^|;\s*)<name>=`, case-insensitive)
 * - OPTIONS preflights are reads — never HYPER_TURBO, never API_WRITE
 * - locale-prefix normalization driven by the configured Paraglide locales
 */

import { isSecureCookieContext } from "@src/databases/auth/constants";
import { locales } from "@src/paraglide/runtime";
import { normalizeHttpMethod } from "@utils/http/method";
import { readSessionIdFromCookieHeader } from "@src/utils/security/session-cookie";

export enum RequestLane {
  FAST_STATIC = "FAST_STATIC",
  HEALTH = "HEALTH",
  HYPER_TURBO = "HYPER_TURBO",
  API_READ = "API_READ",
  API_WRITE = "API_WRITE",
  APP_SSR = "APP_SSR",
  BOOTSTRAP = "BOOTSTRAP",
  FILES = "FILES",
  PUBLIC_SITE = "PUBLIC_SITE",
}

export const CACHEABLE_PREFIXES = [
  "/api/collections",
  "/api/content",
  "/api/settings",
  "/api/system",
  "/api/schema",
  "/api/navigation",
  "/api/themes",
  "/api/config",
  "/api/media",
  "/api/widgets",
  "/api/roles",
  "/api/permission",
  "/api/website-tokens",
  "/api/dashboard",
  "/api/workflows",
  "/api/api-keys",
  "/api/graphql",
  "/api/user",
];

export const CACHEABLE_SEGMENTS_SET = new Set(CACHEABLE_PREFIXES.map((p) => p.slice(5)));

const ADMIN_APP_PREFIXES = [
  "/admin",
  "/dashboard",
  "/config",
  "/mediagallery",
  "/user",
  "/plugin",
  "/content",
  "/collections",
  "/settings",
  "/api-keys",
  "/webhooks",
  "/workflows",
  "/roles",
];

const ADMIN_APP_SEGMENTS_SET = new Set(ADMIN_APP_PREFIXES.map((p) => p.slice(1)));

/**
 * True when the first path segment belongs to the admin application namespace
 * (`/config`, `/dashboard`, `/user`, …). Such paths are never public site
 * content: if no (app) route matched them, the request is a stale or mistyped
 * admin URL and must 404 — not be rendered by the public site loader.
 */
export function isAdminAppPathname(pathname: string): boolean {
  const segment = pathname.split("/")[1] ?? "";
  return ADMIN_APP_SEGMENTS_SET.has(segment);
}

/**
 * Leading `/en`, `/de`, … prefixes built from the configured Paraglide locales —
 * never a generic `[a-z]{2}` (which would misclassify public paths like /about or
 * /blog as APP_SSR). A prefix matches only when the locale is followed by `/` or
 * the end of the path, so `/en-US` and `/enigma` stay public.
 */
const LOCALE_PREFIXES = locales.map((locale) => `/${locale}`);

/**
 * Strip a leading configured locale prefix without allocating on the common
 * no-prefix path. Returns the same string when no locale matches.
 */
function normalizeLocalePath(pathname: string): string {
  for (let i = 0; i < LOCALE_PREFIXES.length; i++) {
    const prefix = LOCALE_PREFIXES[i]!;
    if (!pathname.startsWith(prefix)) continue;
    const next = pathname.charCodeAt(prefix.length);
    // NaN at end-of-string; 47 is `/`. Anything else (`-`, a letter) is not a locale boundary.
    if (Number.isNaN(next) || next === 47) return `/${pathname.slice(prefix.length + 1)}`;
  }
  return pathname;
}

/** Receives the session id when the classifier already parsed the cookie. */
export interface ClassifySink {
  /**
   * Set on API GET/HEAD/OPTIONS. `null` means the cookie was parsed and absent.
   * Left unset for every other lane.
   */
  turboSessionId?: string | null;
}

export function classifyRequest(
  url: URL,
  method: string,
  headers: Headers,
  sink?: ClassifySink,
): RequestLane {
  const path = url.pathname;

  // 1. FAST_STATIC lane (O(1) direct string matches & static extensions)
  // `/_app/remote/*` are SvelteKit remote-function transports (dynamic server
  // code), NOT static assets — they must reach the middleware pipeline so
  // auth/RBAC/rate-limit run and SvelteKit's `private, no-store` cache
  // directive is preserved (stamping an immutable cache header here caches
  // error/redirect envelopes and poisons identical subsequent calls).
  if (
    path === "/favicon.ico" ||
    path.startsWith("/.well-known/") ||
    (path.startsWith("/_app/") && !path.startsWith("/_app/remote/")) ||
    path.startsWith("/static/")
  ) {
    return RequestLane.FAST_STATIC;
  }

  // 2. FILES lane (media storage downloads)
  if (path.startsWith("/files/") || path.startsWith("/media/")) {
    return RequestLane.FILES;
  }

  // 3. HEALTH lane
  if (
    path === "/health" ||
    path === "/healthz" ||
    path === "/livez" ||
    path === "/readyz" ||
    path === "/_healthz" ||
    path === "/api/system/health"
  ) {
    return RequestLane.HEALTH;
  }

  // 4. API lanes
  if (path.startsWith("/api/")) {
    const upperMethod = normalizeHttpMethod(method);
    if (upperMethod === "GET" || upperMethod === "HEAD" || upperMethod === "OPTIONS") {
      const cookie = headers.get("cookie") || "";
      // One parse, same precedence as readSessionCookie. The read lane reuses
      // `sink.turboSessionId` instead of scanning the header again.
      const isSecure = isSecureCookieContext(url.protocol, url.hostname);
      const sessionId = readSessionIdFromCookieHeader(cookie, isSecure);
      if (sink) sink.turboSessionId = sessionId ?? null;
      // Must match production session cookie name (auth_sessions + Host/Secure prefixes).
      // Wrong names silently demote warm sessions to API_READ and disable turbo attribution.
      const hasSessionToken = headers.has("authorization") || sessionId !== undefined;

      const subPath = path.slice(5);
      const firstSlash = subPath.indexOf("/");
      const segment = firstSlash === -1 ? subPath : subPath.slice(0, firstSlash);
      const isCacheable = CACHEABLE_SEGMENTS_SET.has(segment);

      // OPTIONS preflights are never turbo-classified, but also never writes.
      if (hasSessionToken && isCacheable && upperMethod !== "OPTIONS") {
        return RequestLane.HYPER_TURBO;
      }
      return RequestLane.API_READ;
    }
    return RequestLane.API_WRITE;
  }

  // 5. BOOTSTRAP lane
  if (path.startsWith("/setup") || path.startsWith("/login") || path.startsWith("/auth")) {
    return RequestLane.BOOTSTRAP;
  }

  // 6. PUBLIC_SITE vs APP_SSR (handles optional /en/ /de/ locale prefix)
  const normalizedPath = normalizeLocalePath(path);
  let isAdminRoute = normalizedPath === "/";
  if (!isAdminRoute) {
    const adminSub = normalizedPath.startsWith("/") ? normalizedPath.slice(1) : normalizedPath;
    const adminSlash = adminSub.indexOf("/");
    const adminSeg = adminSlash === -1 ? adminSub : adminSub.slice(0, adminSlash);
    isAdminRoute = ADMIN_APP_SEGMENTS_SET.has(adminSeg);
  }

  if (isAdminRoute) {
    return RequestLane.APP_SSR;
  }

  return RequestLane.PUBLIC_SITE;
}
