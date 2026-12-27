/**
 * @file tests/unit/hooks/security-headers.test.ts
 * @description Unit tests for the live `applyAllSecurityHeaders()` utility
 * (`src/hooks/handle-security-headers.ts`) — the function actually invoked from
 * `handleTurboPipeline`, `handleTurboGet`, the rate-limit 429 path, and the
 * top-level error guard. The old standalone `handleSecurityHeaders` Handle was
 * removed (it was not wired into the pipeline).
 *
 * Tests:
 * - Base security headers (X-Frame-Options, nosniff, Referrer-Policy, …)
 * - Upstream stack-fingerprinting headers (`X-Powered-By`, `Server`) stripped
 * - Permissions-Policy lockdown values
 * - Strict-Transport-Security (HSTS) only when isHttps
 * - Cross-origin isolation (COOP/COEP/CORP) on API routes
 * - Email-preview COEP relaxation (sandboxed template iframe) and the logo asset CORP
 * - CSP variants: page (preserves SvelteKit), /api/, /api/graphql
 * - CORS: Vary: Origin on API routes; no Access-Control-* for disallowed origins
 */

import { describe, it, expect, vi } from "vitest";
import {
  applyAllSecurityHeaders,
  applyStaticAssetHeaders,
} from "@src/hooks/handle-security-headers";

// HSTS is gated on `isHttps && !dev` — pin dev:false so the production HTTPS
// path is exercised deterministically (matches adversarial.test.ts pattern).
vi.mock("$app/environment", () => ({ dev: false, browser: false }));

function headersFor(
  pathname: string,
  opts: { isHttps?: boolean; origin?: string | null; preexisting?: [string, string][] } = {},
): Headers {
  const headers = new Headers(opts.preexisting ?? []);
  applyAllSecurityHeaders(headers, opts.isHttps ?? true, opts.origin ?? null, pathname);
  return headers;
}

describe("applyAllSecurityHeaders", () => {
  describe("Base security headers", () => {
    it("strips upstream stack-fingerprinting headers", () => {
      const h = headersFor("/dashboard", {
        preexisting: [
          ["X-Powered-By", "Phusion Passenger(R) 6.2.2"],
          ["Server", "nginx"],
        ],
      });
      expect(h.get("X-Powered-By")).toBeNull();
      expect(h.get("Server")).toBeNull();
    });

    it("omits Access-Control-Allow-Origin for disallowed origins (never echoes null)", () => {
      const h = headersFor("/api/system/version", { origin: "https://evil.example" });
      expect(h.get("Access-Control-Allow-Origin")).toBeNull();
    });

    it("sets X-Frame-Options: DENY", () => {
      expect(headersFor("/dashboard").get("X-Frame-Options")).toBe("DENY");
    });

    it("sets X-Content-Type-Options: nosniff", () => {
      expect(headersFor("/api/data").get("X-Content-Type-Options")).toBe("nosniff");
    });

    it("sets Referrer-Policy: strict-origin-when-cross-origin", () => {
      expect(headersFor("/dashboard").get("Referrer-Policy")).toBe(
        "strict-origin-when-cross-origin",
      );
    });

    it("sets X-XSS-Protection, X-DNS-Prefetch-Control and X-Permitted-Cross-Domain-Policies", () => {
      const h = headersFor("/dashboard");
      expect(h.get("X-XSS-Protection")).toBe("1; mode=block");
      expect(h.get("X-DNS-Prefetch-Control")).toBe("off");
      expect(h.get("X-Permitted-Cross-Domain-Policies")).toBe("none");
    });
  });

  describe("Permissions-Policy", () => {
    it("disables sensitive features but allows clipboard-write/web-share for self", () => {
      const policy = headersFor("/dashboard").get("Permissions-Policy") ?? "";
      for (const feature of [
        "geolocation=()",
        "microphone=()",
        "camera=()",
        "display-capture=()",
        "clipboard-read=()",
      ]) {
        expect(policy).toContain(feature);
      }
      expect(policy).toContain("clipboard-write=(self)");
      expect(policy).toContain("web-share=(self)");
    });
  });

  describe("Strict-Transport-Security", () => {
    it("sets HSTS with 1-year + subdomains + preload when isHttps", () => {
      const hsts = headersFor("/dashboard", { isHttps: true }).get("Strict-Transport-Security");
      expect(hsts).toContain("max-age=31536000");
      expect(hsts).toContain("includeSubDomains");
      expect(hsts).toContain("preload");
    });

    it("does NOT set HSTS for insecure connections", () => {
      expect(
        headersFor("/dashboard", { isHttps: false }).get("Strict-Transport-Security"),
      ).toBeNull();
    });
  });

  describe("Cross-origin isolation (API)", () => {
    it("sets COOP/COEP/CORP on API routes", () => {
      const h = headersFor("/api/collections");
      expect(h.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
      expect(h.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
      expect(h.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    });

    it("uses credentialless COEP for media routes (third-party asset compat)", () => {
      expect(headersFor("/api/media/123").get("Cross-Origin-Embedder-Policy")).toBe(
        "credentialless",
      );
    });

    it("does NOT set Cross-Origin-Resource-Policy on page routes (API-only)", () => {
      const h = headersFor("/dashboard");
      // COOP/COEP come from BASE_HEADERS (applied to all routes); CORP is API-only.
      expect(h.get("Cross-Origin-Resource-Policy")).toBeNull();
      expect(h.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    });
  });

  describe("Email previews (F7)", () => {
    it("relaxes COEP to credentialless only on /email-previews", () => {
      expect(headersFor("/email-previews").get("Cross-Origin-Embedder-Policy")).toBe(
        "credentialless",
      );
      expect(headersFor("/email-previews").get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    });

    it("keeps require-corp on every other page route", () => {
      expect(headersFor("/dashboard").get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
      expect(headersFor("/config").get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
      // A lookalike path must not inherit the preview relaxation.
      expect(headersFor("/email-previews-archive").get("Cross-Origin-Embedder-Policy")).toBe(
        "require-corp",
      );
    });

    it("marks the same-origin preview logo cross-origin for opaque iframe documents", () => {
      const headers = new Headers();
      applyStaticAssetHeaders(headers, "/SveltyCMS.png");
      expect(headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    });

    it("leaves other static assets without an isolation override", () => {
      const headers = new Headers();
      applyStaticAssetHeaders(headers, "/SveltyCMS_Logo.svg");
      expect(headers.get("Cross-Origin-Resource-Policy")).toBeNull();
    });
  });

  describe("Content-Security-Policy", () => {
    it("preserves the SvelteKit page CSP when present", () => {
      const h = headersFor("/dashboard", {
        preexisting: [["Content-Security-Policy", "default-src 'self'; script-src 'self'"]],
      });
      expect(h.get("Content-Security-Policy")).toBe("default-src 'self'; script-src 'self'");
    });

    it("applies the API CSP on /api/ routes", () => {
      const csp = headersFor("/api/collections").get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
    });

    it("applies the strict GraphQL CSP when the playground is disabled", () => {
      const prev = process.env.ALLOW_GRAPHQL_PLAYGROUND;
      process.env.ALLOW_GRAPHQL_PLAYGROUND = "false";
      try {
        const csp = headersFor("/api/graphql").get("Content-Security-Policy") ?? "";
        expect(csp).toContain("default-src 'self'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).not.toContain("unsafe-eval");
      } finally {
        if (prev === undefined) delete process.env.ALLOW_GRAPHQL_PLAYGROUND;
        else process.env.ALLOW_GRAPHQL_PLAYGROUND = prev;
      }
    });
  });

  describe("CORS", () => {
    it("adds Vary: Origin on API routes", () => {
      expect(headersFor("/api/collections").get("Vary")).toContain("Origin");
    });

    it("does NOT add CORS Vary on page routes", () => {
      expect(headersFor("/dashboard").get("Vary")).toBeNull();
    });
  });

  describe("Live Preview same-origin framing (PREVIEW-MIG-18)", () => {
    const kitCsp = "default-src 'self'; frame-ancestors 'none'";

    it("allows same-origin framing only when the signed preview flag is set", () => {
      const headers = new Headers([["Content-Security-Policy", kitCsp]]);
      applyAllSecurityHeaders(headers, true, null, "/", true);

      expect(headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
      expect(headers.get("Content-Security-Policy")).not.toContain("frame-ancestors 'none'");
    });

    it("stays locked down for an unsigned page", () => {
      const headers = new Headers([["Content-Security-Policy", kitCsp]]);
      applyAllSecurityHeaders(headers, true, null, "/");

      expect(headers.get("X-Frame-Options")).toBe("DENY");
      expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    });

    it("allows a signed cross-origin preview ancestor through CSP only", () => {
      const headers = new Headers([["Content-Security-Policy", kitCsp]]);
      applyAllSecurityHeaders(headers, true, null, "/", "http://localhost:5173");

      expect(headers.get("X-Frame-Options")).toBeNull();
      expect(headers.get("Content-Security-Policy")).toContain(
        "frame-ancestors http://localhost:5173",
      );
      expect(headers.get("Content-Security-Policy")).not.toContain("frame-ancestors 'none'");
    });

    it("fails closed for a malformed cross-origin preview ancestor", () => {
      const headers = new Headers([["Content-Security-Policy", kitCsp]]);
      applyAllSecurityHeaders(headers, true, null, "/", "javascript:alert(1)");

      expect(headers.get("X-Frame-Options")).toBe("DENY");
      expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    });

    it("deduplicates Vary: Origin when already present and appends when missing", () => {
      const alreadyHasOrigin = new Headers([["Vary", "Origin"]]);
      applyAllSecurityHeaders(alreadyHasOrigin, false, "http://localhost:5173", "/api/collections");
      expect(alreadyHasOrigin.get("Vary")).toBe("Origin");

      const onlyEncoding = new Headers([["Vary", "Accept-Encoding"]]);
      applyAllSecurityHeaders(onlyEncoding, false, "http://localhost:5173", "/api/collections");
      expect(onlyEncoding.get("Vary")).toBe("Accept-Encoding, Origin");
    });
  });
});
