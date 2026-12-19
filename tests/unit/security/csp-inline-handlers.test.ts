/**
 * @vitest-environment node
 * @file tests/unit/security/csp-inline-handlers.test.ts
 * @description Regression tests for F-018: zero `script-src-attr` inline event handlers
 * (`onload`/`onerror`/`onclick`) across rate-limit 429 HTML, SAML SLO HTTP-POST forms,
 * and `applyAllSecurityHeaders` HTML-CSP preservation.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAllSecurityHeaders } from "@src/hooks/handle-security-headers";
import { renderRateLimitPage } from "@utils/rate-limit-page";

const samlMocks = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  deleteSession: vi.fn(async () => ({ success: true })),
  invalidateSessionCache: vi.fn(),
  validatePostRequestAsync: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: (key: string) => samlMocks.settings.get(key),
  setPrivateSetting: vi.fn(async () => undefined),
  getUntypedSetting: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: { auth: {} },
  getDb: () => ({ auth: { deleteSession: samlMocks.deleteSession } }),
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: samlMocks.invalidateSessionCache,
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  },
}));

vi.mock("@node-saml/node-saml", () => ({
  SAML: vi.fn(function (this: Record<string, unknown>) {
    this.validatePostRequestAsync = samlMocks.validatePostRequestAsync;
    this.validatePostResponseAsync = vi.fn();
    this.validateRedirectAsync = vi.fn();
    this.getLogoutUrlAsync = vi.fn(async () => "https://idp.example.com/slo");
    this.getLogoutResponseUrlAsync = vi.fn(async () => "https://idp.example.com/slo");
  }),
}));

import { _resetSAMLCache, handleSAMLSLO } from "@src/databases/auth/saml-auth";

describe("rate-limit 429 page CSP safety (F-018)", () => {
  it("renders zero inline event handler attributes and binds back button via nonced script", () => {
    const nonce = "deadbeef0123456789abcdef";
    const html = renderRateLimitPage({ retryAfter: "42s", retryAfterSeconds: 42, nonce });

    expect(html).not.toMatch(/\son(?:click|load|error)=/i);
    expect(html).toContain('id="rate-limit-back"');
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain("getElementById('rate-limit-back')");
    expect(html).toContain("addEventListener");
  });

  it("generates a cryptographic nonce automatically when none is passed", () => {
    const html = renderRateLimitPage({ retryAfter: "10s", retryAfterSeconds: 10 });
    expect(html).not.toMatch(/\son(?:click|load|error)=/i);
    expect(html).toMatch(/<script nonce="[0-9a-f]{32}">/i);
  });

  it("escapes attribute characters if an untrusted nonce is passed", () => {
    const html = renderRateLimitPage({
      retryAfter: "5s",
      retryAfterSeconds: 5,
      nonce: '" onclick="alert(1)',
    });
    expect(html).not.toContain('onclick="alert(1)"');
    expect(html).toContain("&quot;");
  });
});

describe("applyAllSecurityHeaders preserves HTML nonced CSP on API routes (F-018)", () => {
  it("keeps explicit nonced CSP on text/html API responses such as 429 or SAML SLO", () => {
    const customCsp =
      "default-src 'none'; script-src 'nonce-abc123'; form-action https://idp.example.com";
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": customCsp,
    });

    applyAllSecurityHeaders(headers, true, null, "/api/auth/saml/slo");
    expect(headers.get("Content-Security-Policy")).toBe(customCsp);
  });

  it("still enforces strict API CSP on JSON API responses", () => {
    const headers = new Headers({
      "Content-Type": "application/json",
    });

    applyAllSecurityHeaders(headers, true, null, "/api/collections/warm-cache");
    const csp = headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
  });
});

describe("SAML SLO HTTP-POST auto-submit form CSP safety (F-018)", () => {
  beforeEach(() => {
    samlMocks.settings.clear();
    samlMocks.settings.set("SAML_ENTRY_POINT", "https://idp.example.com/sso");
    samlMocks.settings.set(
      "SAML_IDP_CERT",
      "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----",
    );
    samlMocks.validatePostRequestAsync.mockReset();
    _resetSAMLCache();
  });

  it("emits no body onload attribute and pairs nonced script with CSP header", async () => {
    samlMocks.validatePostRequestAsync.mockResolvedValueOnce({
      profile: { ID: "_logout-csp-1", nameID: "slo@example.com" },
      loggedOut: true,
    });

    const samlRequest = Buffer.from(
      '<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_logout-csp-1" Version="2.0">' +
        '<saml:NameID xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">slo@example.com</saml:NameID>' +
        "</samlp:LogoutRequest>",
    ).toString("base64");

    const form = new FormData();
    form.set("SAMLRequest", samlRequest);
    form.set("RelayState", "relay-csp");

    const response = await handleSAMLSLO(
      new Request("https://cms.example.com/api/auth/saml/slo", {
        method: "POST",
        body: form,
      }),
      "tenant-1",
    );

    expect(response.status).toBe(200);
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    const nonceMatch = csp.match(/script-src 'nonce-([0-9a-f]+)'/);
    expect(nonceMatch).not.toBeNull();
    expect(csp).toContain("form-action https://idp.example.com");
    expect(csp).not.toContain("unsafe-inline");

    const html = await response.text();
    expect(html).not.toMatch(/\son(?:load|error|click)=/i);
    expect(html).toContain(`<script nonce="${nonceMatch![1]}">`);
    expect(html).toContain('id="saml-post-form"');
    expect(html).toContain("form.submit()");
  });
});
