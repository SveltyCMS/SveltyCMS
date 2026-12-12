/**
 * @file tests/unit/plugins/analytics-loader.test.ts
 * @description Consent gate + script-spec tests for the analytics plugin.
 *
 * ### Features:
 * - consent requires an explicit response AND analytics consent
 * - GA4 / Plausible identifiers are validated before any URL is built
 * - SSR render emits no provider script before consent
 * - injection is nonce-aware and sets no inline event-handler attributes
 * - GA4 bootstrap only writes in-memory globals
 */

import { describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import {
  bootstrapGa4,
  injectAnalyticsScript,
  isConsentGranted,
  removeAnalyticsCookies,
  resolveAnalyticsScript,
  teardownAnalytics,
} from "@src/plugins/analytics/loader";
import AnalyticsLoader from "@src/plugins/analytics/ui/analytics-loader.svelte";

describe("isConsentGranted", () => {
  it("requires both an explicit response and analytics consent", () => {
    expect(isConsentGranted({ responded: false, analytics: false })).toBe(false);
    expect(isConsentGranted({ responded: true, analytics: false })).toBe(false);
    expect(isConsentGranted({ responded: false, analytics: true })).toBe(false);
    expect(isConsentGranted({ responded: true, analytics: true })).toBe(true);
  });
});

describe("resolveAnalyticsScript", () => {
  it("builds a GA4 spec only for a valid measurement id", () => {
    expect(resolveAnalyticsScript({ provider: "ga4", measurementId: "G-ABC1234" })).toEqual({
      provider: "ga4",
      src: "https://www.googletagmanager.com/gtag/js?id=G-ABC1234",
      measurementId: "G-ABC1234",
      attributes: {},
    });

    expect(resolveAnalyticsScript({ provider: "ga4", measurementId: "" })).toBeNull();
    expect(resolveAnalyticsScript({ provider: "ga4", measurementId: "UA-1234" })).toBeNull();
    expect(resolveAnalyticsScript({ provider: "ga4", measurementId: 'G-X"><script>' })).toBeNull();
  });

  it("builds a Plausible spec only for a valid domain", () => {
    expect(resolveAnalyticsScript({ provider: "plausible", domain: "example.com" })).toEqual({
      provider: "plausible",
      src: "https://plausible.io/js/script.js",
      domain: "example.com",
      attributes: { "data-domain": "example.com" },
    });

    expect(resolveAnalyticsScript({ provider: "plausible", domain: "" })).toBeNull();
    expect(resolveAnalyticsScript({ provider: "plausible", domain: "not a domain" })).toBeNull();
    expect(
      resolveAnalyticsScript({ provider: "plausible", domain: "javascript:alert(1)" }),
    ).toBeNull();
  });
});

describe("analytics-loader SSR", () => {
  it("renders no provider script before consent", () => {
    const { head, body } = render(AnalyticsLoader, {
      props: { provider: "ga4", measurementId: "G-ABC1234", consent: false },
    });

    expect(head).not.toContain("googletagmanager.com");
    expect(body).not.toContain("googletagmanager.com");
    expect(head).not.toContain("<script");
    expect(body).not.toContain("<script");
  });

  it("still renders nothing during SSR when consent is granted (injection is client-only)", () => {
    const { head, body } = render(AnalyticsLoader, {
      props: { provider: "plausible", domain: "example.com", consent: true },
    });

    expect(head).not.toContain("plausible.io");
    expect(body).not.toContain("plausible.io");
  });
});

describe("injectAnalyticsScript", () => {
  it("appends one script with the nonce and no inline event handlers", () => {
    const setAttribute = vi.fn();
    const appendChild = vi.fn();
    const script = {
      src: "",
      async: false,
      nonce: "",
      setAttribute,
      remove: vi.fn(),
    } as unknown as HTMLScriptElement;
    const doc = {
      createElement: vi.fn(() => script),
      head: { appendChild },
    } as unknown as Document;

    const returned = injectAnalyticsScript(
      doc,
      {
        provider: "plausible",
        src: "https://plausible.io/js/script.js",
        domain: "example.com",
        attributes: { "data-domain": "example.com" },
      },
      "nonce-123",
    );

    expect(returned).toBe(script);
    expect(script.src).toBe("https://plausible.io/js/script.js");
    expect(script.async).toBe(true);
    expect(script.nonce).toBe("nonce-123");
    expect(setAttribute).toHaveBeenCalledWith("data-domain", "example.com");
    expect(setAttribute).not.toHaveBeenCalledWith("onload", expect.anything());
    expect(setAttribute).not.toHaveBeenCalledWith("onclick", expect.anything());
    expect(appendChild).toHaveBeenCalledWith(script);
  });
});

describe("bootstrapGa4", () => {
  it("queues commands in memory without touching storage or the network", () => {
    const win = {} as Window & {
      dataLayer?: unknown[][];
      gtag?: (...args: unknown[]) => void;
    };

    bootstrapGa4(win, "G-ABC1234");

    expect(win.dataLayer).toHaveLength(2);
    expect(win.dataLayer?.[0]?.[0]).toBe("js");
    expect(win.dataLayer?.[0]?.[1]).toBeInstanceOf(Date);
    expect(win.dataLayer?.[1]).toEqual(["config", "G-ABC1234"]);
  });
});

describe("teardownAnalytics", () => {
  it("clears the GA globals and expires every GA cookie", () => {
    const written: string[] = [];
    const doc = {
      location: { hostname: "www.example.com" },
      get cookie() {
        return "_ga=GA1.1.123; _ga_ABC123=GS1.1.456; sessionid=keep; _gid=789";
      },
      set cookie(value: string) {
        written.push(value);
      },
    } as unknown as Document;
    const win = { document: doc, dataLayer: [], gtag: vi.fn() } as unknown as Window & {
      dataLayer?: unknown[][];
      gtag?: (...args: unknown[]) => void;
    };

    teardownAnalytics(win, doc);

    expect(win.dataLayer).toBeUndefined();
    expect(win.gtag).toBeUndefined();
    // Every GA cookie expires; the unrelated `sessionid` is left alone.
    expect(written.some((value) => value.startsWith("_ga="))).toBe(true);
    expect(written.some((value) => value.startsWith("_ga_ABC123="))).toBe(true);
    expect(written.some((value) => value.startsWith("_gid="))).toBe(true);
    expect(written.some((value) => value.startsWith("sessionid="))).toBe(false);
    expect(written.every((value) => value.includes("Max-Age=0"))).toBe(true);
  });

  it("is a no-op when the document has no cookies", () => {
    const doc = { cookie: "" } as unknown as Document;
    expect(() => removeAnalyticsCookies(doc)).not.toThrow();
  });
});
