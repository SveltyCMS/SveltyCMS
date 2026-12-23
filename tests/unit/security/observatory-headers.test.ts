/**
 * @file tests/unit/security/observatory-headers.test.ts
 * @description Mozilla HTTP Observatory A+ / SecurityHeaders.com baseline
 * contract for `applySecurityHeaders` (the shared header helper used by the
 * boundary/error responses). The full `applyAllSecurityHeaders` matrix lives in
 * `tests/unit/hooks/security-headers.test.ts`; this suite pins the base-header
 * helper's exact values and HSTS gating without re-testing that matrix.
 */

import { describe, it, expect } from "vitest";
import { applySecurityHeaders } from "@src/utils/hook-utils";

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
