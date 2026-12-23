/**
 * @file tests/unit/security/scan-json-payload.test.ts
 * @description Unit coverage for the pure recursive JSON payload threat scanner
 * (`scanJsonPayload`): clean nested documents, XSS/SQLi/traversal at top level,
 * in arrays, and nested; depth limit and cycle termination; non-string primitive
 * handling; prototype-pollution-shaped values; and the MAX_SCAN_LENGTH cap.
 *
 * Features:
 * - Clean nested JSON and rich-text content return `none`
 * - Top-level, array, and nested XSS/SQLi/path-traversal payloads escalate to `high`/`critical`
 * - Depth is bounded at 10 by default (custom `maxDepth` supported) and cycles terminate
 * - Non-string primitives are ignored; oversized strings follow `scanPayload`'s cap
 */

import { describe, expect, it } from "vitest";
import { scanJsonPayload } from "@src/services/security/threat-scan";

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
