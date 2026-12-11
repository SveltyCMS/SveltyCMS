/**
 * @file src/plugins/ab-testing/consent.ts
 * @description Consent gate for the A/B Testing plugin.
 *
 * Exposure is recorded only after the visitor has granted analytics consent.
 * The server re-reads the consent cookie on every assignment request (the
 * client must also wait for consent before calling `/assign`), so a page that
 * renders before consent cannot create an exposure.
 *
 * Features:
 * - Single consent-cookie contract shared with the cookie-consent plugin
 * - Tolerant value parsing (`yes` / `true` / `1` / `granted`)
 * - Pure helpers, safe on the server and in tests
 */

/** Default consent cookie set by the cookie-consent plugin / host. */
export const AB_CONSENT_COOKIE = "ab-consent";

/** Minimal cookie reader shape (structurally compatible with SvelteKit `Cookies`). */
export interface ConsentCookieReader {
  get(name: string): string | undefined;
}

/** True when a consent-cookie value represents an explicit grant. */
export function isConsentGranted(value: string | null | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "yes" || normalized === "true" || normalized === "1" || normalized === "granted"
  );
}

/**
 * Server-side consent check. Returns false when the cookie is absent or
 * explicitly denied — the assign route must not record an exposure then.
 */
export function hasAbConsent(
  cookies: ConsentCookieReader | null | undefined,
  cookieName: string = AB_CONSENT_COOKIE,
): boolean {
  if (!cookies || typeof cookies.get !== "function") return false;
  return isConsentGranted(cookies.get(cookieName));
}
