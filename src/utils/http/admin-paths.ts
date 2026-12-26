/**
 * @file src/utils/http/admin-paths.ts
 * @description Pure admin-application pathname classifier shared between request
 * lane classification and public site catch-all routing.
 *
 * ### Features:
 * - Zero-allocation first-segment lookup against `ADMIN_APP_SEGMENTS_SET`
 * - Pure, zero-dependency helper (breaks `non-hook-imports-hook` inversion)
 */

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

export const ADMIN_APP_SEGMENTS_SET = new Set(ADMIN_APP_PREFIXES.map((p) => p.slice(1)));

/**
 * True when the first path segment belongs to the admin application namespace
 * (`/config`, `/dashboard`, `/user`, …). Such paths are never public site
 * content: if no (app) route matched them, the request is a stale or mistyped
 * admin URL and must 404 — not be rendered by the public site loader.
 */
export function isAdminAppPathname(pathname: string): boolean {
  const firstSlash = pathname.indexOf("/");
  if (firstSlash === -1) return false;
  const start = firstSlash + 1;
  const secondSlash = pathname.indexOf("/", start);
  const segment = secondSlash === -1 ? pathname.slice(start) : pathname.slice(start, secondSlash);
  return segment.length > 0 && ADMIN_APP_SEGMENTS_SET.has(segment);
}
