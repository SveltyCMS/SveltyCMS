/**
 * @file tests/unit/components/dom/cookie-consent-setup-gate.test.ts
 * @description The GDPR consent banner must not auto-open on `/setup`.
 *
 * The consent POST routes through the system-state gate, which answers 503
 * while the site is still in SETUP; opening the banner there produced a
 * console/network error and asked visitors to consent before a site existed.
 * The banner stays active on every other route so post-setup consent audit
 * logging is unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  page: { url: new URL("http://localhost/setup") },
}));

vi.mock("$app/state", () => ({ page: h.page }));

import CookieConsent from "@src/plugins/cookie-consent/cookie-consent.svelte";
import { renderComponent, settle, type RenderedComponent } from "./render";

/** The banner container (only rendered while `showBanner` is true). */
function consentBanner(): Element | null {
  return document.querySelector('[aria-labelledby="cookie-heading"]');
}

/** Wait past the component's 600 ms appearance delay, then flush effects. */
async function waitForBannerWindow(): Promise<void> {
  await vi.advanceTimersByTimeAsync(700);
  vi.useRealTimers();
  await settle();
}

describe("Cookie consent banner — setup gating", () => {
  let rendered: RenderedComponent | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    h.page.url = new URL("http://localhost/setup");
  });

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
    vi.useRealTimers();
  });

  it("does not auto-open on the setup wizard", async () => {
    rendered = renderComponent(CookieConsent);

    await waitForBannerWindow();

    expect(consentBanner()).toBeNull();
  });

  it("still opens after setup on normal routes", async () => {
    h.page.url = new URL("http://localhost/dashboard");
    rendered = renderComponent(CookieConsent);

    await waitForBannerWindow();

    expect(consentBanner()).not.toBeNull();
  });

  it("does not open inside a Live Preview iframe (preview_token)", async () => {
    // The preview iframe loads the public site with a signed preview_token; the
    // banner must not cover the page being previewed. Normal public pages never
    // carry the token, so consent logging there is unaffected.
    h.page.url = new URL("http://localhost/?preview_token=abc123&lang=en");
    rendered = renderComponent(CookieConsent);

    await waitForBannerWindow();

    expect(consentBanner()).toBeNull();
  });
});
