/**
 * @file tests/unit/security/threat-scan.test.ts
 * @description Linear ReDoS-safe threat scanner and recursive JSON payload scanner coverage.
 *
 * Features:
 * - threat-scan: original suite (kept verbatim)
 * - scan-json-payload: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect } from "vitest";
import {
  decodeIfEncoded,
  inspectRequest,
  isAiOrScannerBot,
  isCleanRequestSurface,
  isHoneypotPath,
  isCleanJsonSurface,
  scanPayload,
  scanUrl,
  scanUserAgent,
  splitRequestUrl,
  scanJsonPayload,
} from "@src/services/security/threat-scan";

describe("threat-scan linear WAF", () => {
  it("treats ordinary collection URLs as a clean surface", () => {
    expect(isCleanRequestSurface("/api/collections/posts")).toBe(true);
    expect(isCleanRequestSurface("?limit=10")).toBe(true);
    expect(isCleanRequestSurface("/api/collections/posts?limit=10")).toBe(true);
    expect(isCleanRequestSurface("id=1; DROP TABLE x")).toBe(false);
    expect(isCleanRequestSurface("/api/files/../../etc/passwd")).toBe(false);
  });

  it("allows clean collection reads", () => {
    const result = inspectRequest("/api/user/profile", "locale=en&page=1", {
      host: "localhost:5173",
    });
    expect(result.blocked).toBe(false);
  });

  it("blocks path traversal (raw and encoded)", () => {
    const raw = inspectRequest("/api/files/../../etc/passwd", "", {});
    expect(raw.blocked).toBe(true);
    expect(raw.threatType).toBe("PATH_TRAVERSAL");

    const encoded = inspectRequest("/api/files", "file=%2e%2e%2fconfig.json", {});
    expect(encoded.blocked).toBe(true);
    expect(encoded.threatType).toBe("PATH_TRAVERSAL");
  });

  it("blocks prototype pollution, XSS, SQLi, and header splitting", () => {
    expect(inspectRequest("/api/update", "__proto__[isAdmin]=true", {}).threatType).toBe(
      "PROTOTYPE_POLLUTION",
    );
    expect(inspectRequest("/api/search", "q=<script>alert(1)</script>", {}).threatType).toBe("XSS");
    expect(inspectRequest("/api/user", "avatar=javascript:alert(1)", {}).threatType).toBe("XSS");
    expect(
      inspectRequest("/api/content", "id=1%20UNION%20SELECT%20*%20FROM%20users", {}).threatType,
    ).toBe("SQLI");
    expect(
      inspectRequest("/api/content", "id=1; DROP TABLE collection_posts;", {}).threatType,
    ).toBe("SQLI");
    expect(
      inspectRequest("/api/headers", "", {
        "x-custom-header": "test\r\nSet-Cookie: session=evil",
      }).threatType,
    ).toBe("HEADER_SPLITTING");
  });

  it("returns quickly on pathological ReDoS bait", () => {
    const bait = `${"select ".repeat(400)}${"a".repeat(4000)} from ${"b".repeat(4000)} where`;
    // Warm up regex paths before sampling so cold JIT/coverage compilation doesn't flake CI.
    inspectRequest("/api/search", "q=select a from b where", {});
    scanPayload("select a from b where");

    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      inspectRequest("/api/search", `q=${bait}`, {});
      scanPayload(bait);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    const medianElapsed = samples[2];
    const limit = process.env.CI ? 100 : 50;
    expect(medianElapsed).toBeLessThan(limit);
  });
});

describe("threat-scan payload / UA / URL", () => {
  it("flags quote-bearing payloads as critical SQLi (AuthGuard semantics)", () => {
    expect(scanPayload("O'Brien")).toBe("critical");
    expect(scanPayload("'; DROP TABLE users; --")).toBe("critical");
  });

  it("flags XSS and traversal at high", () => {
    expect(scanPayload("<script>alert(1)</script>")).toBe("high");
    expect(scanPayload("../../etc/passwd")).toBe("high");
  });

  it("allows clean ASCII URLs without decoding", () => {
    expect(decodeIfEncoded("/api/collections/posts?limit=10")).toBe(
      "/api/collections/posts?limit=10",
    );
    expect(scanPayload("/api/collections/posts?limit=10")).toBe("none");
  });

  it("detects scanner UAs and credential query keys", () => {
    expect(scanUserAgent("sqlmap/1.7")).toBe("high");
    expect(scanUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("none");
    expect(scanUrl("/api/users?password=secret")).toBe("high");
    expect(scanUrl("/api/collections?limit=10")).toBe("none");
  });

  it("classifies honeypot paths and AI/scanner bots", () => {
    expect(isHoneypotPath("/wp-admin")).toBe(true);
    expect(isHoneypotPath("/.git/HEAD")).toBe(true);
    expect(isHoneypotPath("/api/collections")).toBe(false);
    expect(isAiOrScannerBot("sqlmap/1.7")).toBe(true);
    expect(isAiOrScannerBot("Mozilla/5.0")).toBe(false);
  });

  it("splits request URLs without new URL()", () => {
    expect(splitRequestUrl("http://localhost/api/collections/posts?limit=10")).toEqual({
      pathname: "/api/collections/posts",
      search: "?limit=10",
    });
    expect(splitRequestUrl("http://localhost/api/files/../../etc/passwd").pathname).toBe(
      "/api/files/../../etc/passwd",
    );
  });
});

describe("scan-json-payload", () => {
  const MAX_SCAN_LENGTH = 32768;
  const XSS_PAYLOAD = "<script>alert(1)</script>";
  const SQLI_PAYLOAD = "'; DROP TABLE users; --";
  const TRAVERSAL_PAYLOAD = "../../etc/passwd";

  function wrapDepth(depth: number, leaf: unknown): unknown {
    let value = leaf;
    for (let i = 0; i < depth; i++) {
      value = { child: value };
    }
    return value;
  }

  describe("scanJsonPayload", () => {
    it("returns none for clean nested JSON documents", () => {
      const clean = {
        title: "Hello World",
        content: "Clean text with ordinary punctuation!",
        status: "draft",
        stats: { views: 42, published: false, score: 1.5, tags: ["news", "release"] },
        nested: { list: [{ label: "one" }, { label: "two" }] },
        note: null,
        missing: undefined,
        empty: "",
      };
      expect(scanJsonPayload(clean)).toBe("none");
      expect(scanJsonPayload([clean, clean])).toBe("none");
    });

    it("classifies top-level string payloads", () => {
      expect(scanJsonPayload(XSS_PAYLOAD)).toBe("high");
      expect(scanJsonPayload("javascript:alert(1)")).toBe("high");
      expect(scanJsonPayload(TRAVERSAL_PAYLOAD)).toBe("high");
      expect(scanJsonPayload(SQLI_PAYLOAD)).toBe("critical");
      expect(scanJsonPayload("O'Brien")).toBe("critical");
    });

    it("finds payloads inside arrays at any depth", () => {
      expect(scanJsonPayload(["clean", 42, { name: "ok" }, XSS_PAYLOAD])).toBe("high");
      expect(scanJsonPayload([[{ deep: ["ok", TRAVERSAL_PAYLOAD] }]])).toBe("high");
      expect(
        scanJsonPayload({
          items: [{ title: "safe" }, { title: SQLI_PAYLOAD }],
        }),
      ).toBe("critical");
    });

    it("escalates to the highest threat across sibling values", () => {
      expect(scanJsonPayload({ a: XSS_PAYLOAD, b: SQLI_PAYLOAD })).toBe("critical");
      expect(scanJsonPayload({ a: SQLI_PAYLOAD, b: XSS_PAYLOAD })).toBe("critical");
      expect(scanJsonPayload({ outer: { inner: { value: "javascript:alert(1)" } } })).toBe("high");
    });

    it("scans values stored under prototype-pollution-shaped keys", () => {
      const pollutionShape = JSON.parse(
        '{"__proto__":{"polluted":"<script>alert(1)</script>"},"constructor":{"prototype":{"x":"javascript:alert(1)"}}}',
      ) as unknown;
      expect(scanJsonPayload(pollutionShape)).toBe("high");

      // Parity with the full-pipeline response-service scanner: forbidden keys are
      // rejected by `assertSafeJsonObject`, while `scanPayload` itself treats the
      // prototype-pollution probe strings as inert.
      expect(scanJsonPayload({ title: "__proto__[isAdmin]=true" })).toBe("none");
    });

    it("only scans up to the default depth of 10", () => {
      expect(scanJsonPayload(wrapDepth(10, XSS_PAYLOAD))).toBe("high");
      expect(scanJsonPayload(wrapDepth(11, XSS_PAYLOAD))).toBe("none");
      expect(scanJsonPayload(wrapDepth(9, [XSS_PAYLOAD]))).toBe("high");
      expect(scanJsonPayload(wrapDepth(10, [XSS_PAYLOAD]))).toBe("none");
    });

    it("honors a custom maxDepth and starting depth", () => {
      expect(scanJsonPayload(wrapDepth(2, XSS_PAYLOAD), 0, 1)).toBe("none");
      expect(scanJsonPayload(wrapDepth(2, XSS_PAYLOAD), 0, 2)).toBe("high");
      expect(scanJsonPayload({ a: XSS_PAYLOAD }, 9, 10)).toBe("high");
      expect(scanJsonPayload({ a: XSS_PAYLOAD }, 10, 10)).toBe("none");
    });

    it("terminates on cyclic objects without blowing the stack", () => {
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      expect(scanJsonPayload(loop)).toBe("none");

      const cyclicWithPayload: Record<string, unknown> = { payload: XSS_PAYLOAD };
      cyclicWithPayload.self = cyclicWithPayload;
      expect(scanJsonPayload(cyclicWithPayload)).toBe("high");
    });

    it("ignores non-string primitives", () => {
      expect(
        scanJsonPayload({
          number: 42,
          zero: 0,
          negative: -1,
          truthy: true,
          falsy: false,
          nil: null,
          missing: undefined,
          big: 10n,
          nan: Number.NaN,
          empty: "",
        }),
      ).toBe("none");
      expect(scanJsonPayload(42)).toBe("none");
      expect(scanJsonPayload(true)).toBe("none");
      expect(scanJsonPayload(null)).toBe("none");
      expect(scanJsonPayload(undefined)).toBe("none");
    });

    it("follows the MAX_SCAN_LENGTH cap while still scanning sibling values", () => {
      const atCap = XSS_PAYLOAD + "a".repeat(MAX_SCAN_LENGTH - XSS_PAYLOAD.length);
      expect(atCap.length).toBe(MAX_SCAN_LENGTH);
      expect(scanJsonPayload({ atCap })).toBe("high");

      const oversized = XSS_PAYLOAD + "a".repeat(MAX_SCAN_LENGTH);
      expect(oversized.length).toBeGreaterThan(MAX_SCAN_LENGTH);
      expect(scanJsonPayload({ oversized })).toBe("none");
      expect(scanJsonPayload({ oversized, small: XSS_PAYLOAD })).toBe("high");
    });
  });

  describe("isCleanJsonSurface", () => {
    it("accepts clean serialized JSON objects and arrays", () => {
      const cleanObj = JSON.stringify({
        title: "Quarterly Product Release 2026",
        slug: "quarterly-product-release-2026",
        status: "published",
        views: 1420,
        tags: ["cms", "performance"],
        publishedAt: "2026-12-25T19:00:00Z",
      });
      const cleanArr = JSON.stringify([
        { title: "Row 1", count: 1 },
        { title: "Row 2", count: 2 },
      ]);

      expect(isCleanJsonSurface(cleanObj)).toBe(true);
      expect(isCleanJsonSurface(cleanArr)).toBe(true);
      expect(scanPayload(cleanObj)).toBe("none");
      expect(scanPayload(cleanArr)).toBe("none");
    });

    it("rejects non-JSON strings and oversized strings", () => {
      expect(isCleanJsonSurface("")).toBe(false);
      expect(isCleanJsonSurface("plain text")).toBe(false);
      expect(isCleanJsonSurface(`{"a":"${"x".repeat(MAX_SCAN_LENGTH)}"}`)).toBe(false);
    });

    it("falls through to full scan for every OWASP threat class wrapped in JSON", () => {
      const threatCases: Array<[string, "high" | "critical"]> = [
        [JSON.stringify({ html: XSS_PAYLOAD }), "high"],
        [JSON.stringify({ href: "javascript:alert(1)" }), "high"],
        [JSON.stringify({ href: "vbscript:msgbox(1)" }), "high"],
        [JSON.stringify({ img: "onerror=alert(1)" }), "high"],
        [JSON.stringify({ path: TRAVERSAL_PAYLOAD }), "high"],
        [JSON.stringify({ name: "O'Brien" }), "critical"],
        [JSON.stringify({ q: SQLI_PAYLOAD }), "critical"],
        [JSON.stringify({ enc: "%3Cscript%3Ealert(1)%3C/script%3E" }), "high"],
      ];

      for (const [payload, expected] of threatCases) {
        expect(isCleanJsonSurface(payload), payload).toBe(false);
        expect(scanPayload(payload), payload).toBe(expected);
      }

      // Raw JSON unicode escapes, SQL comments, prototype keys, template markers,
      // and data: URIs must also fall through instead of taking the clean fast path.
      expect(isCleanJsonSurface('{"tpl":"{{7*7}}"}')).toBe(false);
      expect(isCleanJsonSurface('{"tpl":"${process.env}"}')).toBe(false);
      expect(isCleanJsonSurface('{"x":"\\u003cscript\\u003e"}')).toBe(false);
      expect(isCleanJsonSurface('{"x":"-- comment"}')).toBe(false);
      expect(isCleanJsonSurface('{"x":"/* comment */"}')).toBe(false);
      expect(isCleanJsonSurface('{"__proto__":{}}')).toBe(false);
      expect(isCleanJsonSurface('{"u":"data:text/html,hi"}')).toBe(false);
    });
  });
});
