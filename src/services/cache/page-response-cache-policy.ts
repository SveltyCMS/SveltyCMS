/**
 * @file src/services/cache/page-response-cache-policy.ts
 * @description Response `Cache-Control` + CDN tag policy for public HTML SSR pages.
 *
 * The API read lane sets a public policy for anonymous JSON reads
 * (`collection-read-cache-policy.ts`). The site starter's HTML pages under
 * `(site)/.../+page.server.ts` returned no `Cache-Control` at all, so a shared
 * cache could not store a published page and every visitor paid a full SSR
 * pass. This module is the single place that decides the HTML page policy and
 * the CDN tags a page response carries, so the two site loaders and the tests
 * cannot drift.
 *
 * The tags reuse the vocabulary the write path already invalidates
 * (`triggerCdnPurge` expands `collection:`/`doc:` into `c:`/`e:`), so a
 * publish/edit purge reaches a cached HTML page without a second mechanism.
 *
 * Features:
 * - `PUBLIC_PAGE_CACHE_CONTROL` — same public window as the API read lane
 *   (`public, max-age=0, s-maxage=60, stale-while-revalidate=300`)
 * - `applyPublicPageHeaders()` — writes the policy plus `Vary` and the
 *   `Surrogate-Key`/`Cache-Tag` headers through SvelteKit's `setHeaders`
 * - Anonymous published pages only: drafts, previews, signed-in viewers and
 *   A/B-variant responses keep the private policy
 */

import {
  PUBLIC_READ_CACHE_CONTROL,
  PRIVATE_READ_CACHE_CONTROL,
} from "@src/services/cache/collection-read-cache-policy";
import { buildPublicCdnTagHeaders } from "@src/services/cache/collection-etag";

/** Public HTML page policy — the API read lane's public window, reused. */
export const PUBLIC_PAGE_CACHE_CONTROL = PUBLIC_READ_CACHE_CONTROL;

/** Credentialed, draft or preview page responses never share a cached body. */
export const PRIVATE_PAGE_CACHE_CONTROL = PRIVATE_READ_CACHE_CONTROL;

/** The collection the site starter pages live in. */
const SITE_PAGE_COLLECTION = "pages";

export interface PublicPagePolicyInput {
  /** Tenant the page belongs to; `null`/`undefined` is the global scope. */
  tenantId?: string | null;
  /** The resolved page entry id, when the loader resolved one. */
  entryId?: string | null;
  /** A draft or preview render is never publicly cacheable. */
  isDraft?: boolean;
  /** The viewer is signed in — the response is for that person only. */
  signedIn?: boolean;
  /** An A/B variant was resolved for this response. */
  hasAbVariant?: boolean;
}

/**
 * Decide whether this page response is publicly cacheable.
 *
 * Draft previews, signed-in viewers and A/B-variant renders are excluded: the
 * first two are per-viewer, and a variant is chosen per visitor (consent /
 * sticky assignment) so a shared cache would pin one variant for everyone.
 */
export function isPubliclyCacheablePage(input: PublicPagePolicyInput): boolean {
  if (input.isDraft) return false;
  if (input.signedIn) return false;
  if (input.hasAbVariant) return false;
  return true;
}

/**
 * Build the headers a public page response carries.
 *
 * `Vary` drops `Cookie` (a cookie would fragment a shared cache) and keeps
 * `Accept-Encoding`, matching the API lane's public policy.
 */
export function buildPublicPageHeaders(input: PublicPagePolicyInput): Record<string, string> {
  const tags = buildPublicCdnTagHeaders(input.tenantId, SITE_PAGE_COLLECTION, input.entryId);
  return {
    "Cache-Control": PUBLIC_PAGE_CACHE_CONTROL,
    Vary: "Accept-Encoding",
    ...tags,
  };
}

/**
 * Apply the page policy through SvelteKit's `setHeaders` callback.
 *
 * Call this on the loader's successful return path only (the loader throws
 * `error()`/`redirect()` otherwise, so no 404/302 response reaches here). A
 * non-cacheable page still gets the private policy so a shared cache never
 * stores a per-viewer body.
 */
export function applyPublicPageHeaders(
  setHeaders: ((headers: Record<string, string>) => void) | undefined,
  input: PublicPagePolicyInput,
): void {
  if (typeof setHeaders !== "function") return;
  if (!isPubliclyCacheablePage(input)) {
    setHeaders({ "Cache-Control": PRIVATE_PAGE_CACHE_CONTROL, Vary: "Cookie" });
    return;
  }
  setHeaders(buildPublicPageHeaders(input));
}
