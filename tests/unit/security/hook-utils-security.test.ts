/**
 * @file tests/unit/security/hook-utils-security.test.ts
 * @description Security header baseline, test-mode gate, and trusted-proxy CIDR matching in hook-utils.
 *
 * Features:
 * - observatory-headers: merged suite preserved verbatim under its stem describe
 * - test-mode-gate: merged suite preserved verbatim under its stem describe
 * - trusted-proxy-cidr: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect } from "vitest";
import { applySecurityHeaders, resolveTestMode, isTrustedProxyIp } from "@src/utils/hook-utils";

describe("observatory-headers", () => {
  const BASELINE_HEADERS: [string, string][] = [
    ["X-Frame-Options", "DENY"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "strict-origin-when-cross-origin"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Cross-Origin-Embedder-Policy", "require-corp"],
    ["X-DNS-Prefetch-Control", "off"],
    ["X-Permitted-Cross-Domain-Policies", "none"],
  ];

  describe("applySecurityHeaders — Observatory baseline", () => {
    it.each(BASELINE_HEADERS)("sets %s to %s", (name, expected) => {
      const headers = new Headers();
      applySecurityHeaders(headers, true);
      expect(headers.get(name)).toBe(expected);
    });

    it("sets HSTS with one year, subdomains and preload on HTTPS", () => {
      const headers = new Headers();
      applySecurityHeaders(headers, true);

      expect(headers.get("Strict-Transport-Security")).toBe(
        "max-age=31536000; includeSubDomains; preload",
      );
    });

    it("omits HSTS on plain HTTP", () => {
      const headers = new Headers();
      applySecurityHeaders(headers, false);
      expect(headers.get("Strict-Transport-Security")).toBeNull();
    });

    it("overwrites spoofed baseline headers with the strict values", () => {
      const headers = new Headers([
        ["X-Frame-Options", "ALLOWALL"],
        ["X-Content-Type-Options", "sniff"],
      ]);
      applySecurityHeaders(headers, false);

      expect(headers.get("X-Frame-Options")).toBe("DENY");
      expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    });

    it("leaves unrelated response headers untouched", () => {
      const headers = new Headers({
        "X-Request-ID": "req-123",
        "Cache-Control": "no-store",
      });
      applySecurityHeaders(headers, true);

      expect(headers.get("X-Request-ID")).toBe("req-123");
      expect(headers.get("Cache-Control")).toBe("no-store");
    });
  });
});

describe("test-mode-gate", () => {
  describe("resolveTestMode", () => {
    it("fails closed on a production server without a secret", () => {
      expect(
        resolveTestMode({ NODE_ENV: "production", TEST_MODE: "true", TEST_API_SECRET: "" }),
      ).toBe(false);
      expect(resolveTestMode({ NODE_ENV: "production", VITE_TEST_MODE: "true" })).toBe(false);
      expect(resolveTestMode({ NODE_ENV: "production", PLAYWRIGHT_TEST: "true" })).toBe(false);
    });

    it("honours a non-empty TEST_API_SECRET in production", () => {
      expect(
        resolveTestMode({ NODE_ENV: "production", TEST_MODE: "true", TEST_API_SECRET: "s3cret" }),
      ).toBe(true);
    });

    it("honours the explicit production override", () => {
      expect(
        resolveTestMode({
          NODE_ENV: "production",
          TEST_MODE: "true",
          ALLOW_TEST_MODE_IN_PROD: "true",
        }),
      ).toBe(true);
    });

    it("keeps the flag in development for the E2E preview servers", () => {
      expect(resolveTestMode({ NODE_ENV: "development", TEST_MODE: "true" })).toBe(true);
      expect(resolveTestMode({ TEST_MODE: "true" })).toBe(true);
    });

    it("requires a test flag", () => {
      expect(resolveTestMode({ NODE_ENV: "development" })).toBe(false);
      expect(resolveTestMode(undefined)).toBe(false);
    });
  });
});

describe("trusted-proxy-cidr", () => {
  describe("isTrustedProxyIp", () => {
    it("matches an exact IPv4 entry", () => {
      expect(isTrustedProxyIp("10.1.2.3", ["10.1.2.3"])).toBe(true);
      expect(isTrustedProxyIp("10.1.2.4", ["10.1.2.3"])).toBe(false);
    });

    it("matches IPv4 CIDR blocks", () => {
      expect(isTrustedProxyIp("10.4.5.6", ["10.0.0.0/8"])).toBe(true);
      expect(isTrustedProxyIp("11.4.5.6", ["10.0.0.0/8"])).toBe(false);
      expect(isTrustedProxyIp("172.20.1.1", ["172.16.0.0/12"])).toBe(true);
      expect(isTrustedProxyIp("172.32.1.1", ["172.16.0.0/12"])).toBe(false);
      expect(isTrustedProxyIp("192.168.0.12", ["192.168.0.0/24"])).toBe(true);
      expect(isTrustedProxyIp("192.168.1.12", ["192.168.0.0/24"])).toBe(false);
    });

    it("handles the /32 and /0 edges", () => {
      expect(isTrustedProxyIp("10.0.0.1", ["10.0.0.1/32"])).toBe(true);
      expect(isTrustedProxyIp("10.0.0.2", ["10.0.0.1/32"])).toBe(false);
      expect(isTrustedProxyIp("8.8.8.8", ["0.0.0.0/0"])).toBe(true);
    });

    it("matches IPv6 and IPv6 CIDR", () => {
      expect(isTrustedProxyIp("::1", ["::1"])).toBe(true);
      expect(isTrustedProxyIp("2001:db8:1::5", ["2001:db8::/32"])).toBe(true);
      expect(isTrustedProxyIp("2001:db9:1::5", ["2001:db8::/32"])).toBe(false);
    });

    it("normalises IPv4-mapped IPv6 addresses", () => {
      expect(isTrustedProxyIp("::ffff:10.0.0.5", ["10.0.0.0/8"])).toBe(true);
      expect(isTrustedProxyIp("10.0.0.5", ["::ffff:10.0.0.0/104"])).toBe(true);
    });

    it('honours the "all" sentinel and an empty list', () => {
      expect(isTrustedProxyIp("203.0.113.9", "all")).toBe(true);
      expect(isTrustedProxyIp("203.0.113.9", [])).toBe(false);
    });

    it("ignores malformed entries instead of trusting everything", () => {
      expect(isTrustedProxyIp("10.0.0.1", ["10.0.0.0/99"])).toBe(false);
      expect(isTrustedProxyIp("10.0.0.1", ["not-an-ip"])).toBe(false);
    });
  });

  describe("trusted-proxy: malformed entries fail closed", () => {
    it.each([
      ["overlong address with compression", "1:2:3:4:5:6:7:8::/64"],
      ["overlong address without compression", "1:2:3:4:5:6:7:8:9/64"],
    ])("rejects an %s without throwing", (_label, entry) => {
      expect(() => isTrustedProxyIp("2001:db8::1", [entry])).not.toThrow();
      expect(isTrustedProxyIp("2001:db8::1", [entry])).toBe(false);
      expect(isTrustedProxyIp("1:2:3:4:5:6:7:8", [entry])).toBe(false);
    });

    it.each([
      ["double compression", "1::2::3/64"],
      ["triple colon", "1:::2/64"],
      ["leading colon", ":1::2/64"],
      ["trailing colon before prefix", "1::2:/64"],
    ])("rejects %s without throwing", (_label, entry) => {
      expect(() => isTrustedProxyIp("1:2::3", [entry])).not.toThrow();
      expect(isTrustedProxyIp("1:2::3", [entry])).toBe(false);
    });

    it("rejects out-of-range prefixes", () => {
      expect(isTrustedProxyIp("10.0.0.1", ["10.0.0.0/33"])).toBe(false);
      expect(isTrustedProxyIp("2001:db8::1", ["2001:db8::/129"])).toBe(false);
      expect(isTrustedProxyIp("10.0.0.1", ["10.0.0.0/-1"])).toBe(false);
    });

    it("still accepts valid edge forms", () => {
      expect(isTrustedProxyIp("2001:db8::1", ["::/0"])).toBe(true);
      expect(isTrustedProxyIp("::1", ["::1/128"])).toBe(true);
      expect(isTrustedProxyIp("1:2:3:4:5:6:7:8", ["1:2:3:4:5:6:7:8/128"])).toBe(true);
    });
  });
});
