/**
 * @file src/plugins/analytics/loader.ts
 * @description Pure decision + injection helpers for the consent-gated analytics loader.
 *
 * The Svelte component owns the reactivity; this module owns the security
 * contract so it can be unit-tested without a DOM:
 *
 * - `isConsentGranted` requires an explicit response *and* analytics consent.
 * - Provider identifiers are validated before any URL is built.
 * - `injectAnalyticsScript` creates a single `<script>` element with no inline
 *   `onload`/`onclick` attributes (CSP-safe); the nonce is applied explicitly.
 *
 * ### Features:
 * - GA4 measurement-ID validation (`G-…`) and Plausible domain validation
 * - No PII in the request (only the configured public measurement target)
 * - Nonce-aware script injection for SvelteKit nonce-mode CSP
 */

/** Supported analytics providers. */
export type AnalyticsProvider = "ga4" | "plausible";

/** Raw plugin settings used to resolve a script specification. */
export interface AnalyticsConfig {
  provider: AnalyticsProvider;
  measurementId?: string;
  domain?: string;
}

/** Consent signal shape, structurally compatible with the cookie-consent store. */
export interface AnalyticsConsentSignal {
  responded: boolean;
  analytics: boolean;
}

/** Resolved script specification (never contains PII). */
export interface AnalyticsScriptSpec {
  provider: AnalyticsProvider;
  src: string;
  measurementId?: string;
  domain?: string;
  attributes: Record<string, string>;
}

const GA4_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/i;
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const GA4_SCRIPT_ORIGIN = "https://www.googletagmanager.com";
const PLAUSIBLE_SCRIPT_URL = "https://plausible.io/js/script.js";

/**
 * True only when the visitor explicitly responded and granted analytics consent.
 */
export function isConsentGranted(signal: AnalyticsConsentSignal): boolean {
  return signal.responded === true && signal.analytics === true;
}

/**
 * Resolve a provider script specification from settings, or `null` when the
 * provider/id/domain is missing or invalid (nothing is injected then).
 */
export function resolveAnalyticsScript(config: AnalyticsConfig): AnalyticsScriptSpec | null {
  if (config.provider === "ga4") {
    const measurementId = config.measurementId?.trim() ?? "";
    if (!GA4_ID_PATTERN.test(measurementId)) return null;
    return {
      provider: "ga4",
      src: `${GA4_SCRIPT_ORIGIN}/gtag/js?id=${encodeURIComponent(measurementId)}`,
      measurementId,
      attributes: {},
    };
  }

  if (config.provider === "plausible") {
    const domain = config.domain?.trim().toLowerCase() ?? "";
    if (!DOMAIN_PATTERN.test(domain)) return null;
    return {
      provider: "plausible",
      src: PLAUSIBLE_SCRIPT_URL,
      domain,
      attributes: { "data-domain": domain },
    };
  }

  return null;
}

/**
 * Create and append the provider script. Returns the element so the caller can
 * remove it when consent is withdrawn.
 *
 * No inline event handler attributes are set — CSP `script-src-attr` blocks them
 * and the nonce is applied through the DOM property/attribute instead.
 */
export function injectAnalyticsScript(
  doc: Document,
  spec: AnalyticsScriptSpec,
  nonce?: string,
): HTMLScriptElement {
  const script = doc.createElement("script");
  script.src = spec.src;
  script.async = true;
  if (nonce) {
    script.nonce = nonce;
  }
  for (const [name, value] of Object.entries(spec.attributes)) {
    script.setAttribute(name, value);
  }
  doc.head.appendChild(script);
  return script;
}

interface GtagWindow {
  dataLayer?: unknown[][];
  gtag?: (...args: unknown[]) => void;
}

/**
 * Bootstrap the GA4 command queue. This only mutates in-memory globals — no
 * cookie, storage write, or network request happens here.
 */
export function bootstrapGa4(win: Window, measurementId: string): void {
  const target = win as Window & GtagWindow;
  target.dataLayer = target.dataLayer ?? [];
  const gtag = (...args: unknown[]) => {
    target.dataLayer?.push(args);
  };
  target.gtag = gtag;
  gtag("js", new Date());
  gtag("config", measurementId);
}

/** Cookie names GA4 writes; all of them are first-party. */
const GA4_COOKIE_PREFIXES = ["_ga", "_gid", "_gat"] as const;

function expireCookie(doc: Document, name: string): void {
  // Try the host and the bare (www-stripped) domain: GA writes `_ga` on the
  // registrable domain, which is not always reachable from the subdomain.
  doc.cookie = `${name}=; Max-Age=0; path=/`;
  const host = doc.location?.hostname;
  if (!host) return;
  doc.cookie = `${name}=; Max-Age=0; path=/; domain=${host}`;
  const bare = host.replace(/^www\./, "");
  if (bare && bare !== host) {
    doc.cookie = `${name}=; Max-Age=0; path=/; domain=.${bare}`;
  }
}

/**
 * Expire the GA4 first-party cookies that are visible to this document. A
 * withdrawn consent must stop future collection **and** remove what the script
 * already wrote; removing the `<script>` alone left `_ga` readable.
 */
export function removeAnalyticsCookies(doc: Document): void {
  if (!doc?.cookie) return;
  for (const part of doc.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (!name) continue;
    const isGa4 = GA4_COOKIE_PREFIXES.some(
      (prefix) => name === prefix || name.startsWith(`${prefix}_`),
    );
    if (isGa4) expireCookie(doc, name);
  }
}

/**
 * Undo an injection: drop the script, reset the GA command queue globals and
 * expire the cookies the provider wrote. Safe to call when nothing was injected.
 */
export function teardownAnalytics(win: Window, doc: Document = win.document): void {
  const target = win as Window & GtagWindow;
  delete target.gtag;
  delete target.dataLayer;
  removeAnalyticsCookies(doc);
}
