/**
 * @file tests/unit/utils/json-guard.test.ts
 * @description Unit tests for pre-parser JSON depth, key-count, and prototype-pollution guard.
 */

import { describe, expect, it } from "vitest";
import {
  assertSafeJsonObject,
  guardJsonPayload,
  isPrototypePollutionKey,
  JsonGuardError,
  jsonGuardOptionsForPayload,
} from "../../../src/utils/security/json-guard";

describe("json-guard", () => {
  it("parses valid JSON within limits", () => {
    const result = guardJsonPayload('{"title":"Hello","tags":["a","b"]}');
    expect(result).toEqual({ title: "Hello", tags: ["a", "b"] });
  });

  it("rejects payloads exceeding maxBytes", () => {
    expect(() => guardJsonPayload('{"a":"123456"}', { maxBytes: 5 })).toThrowError(JsonGuardError);
    try {
      guardJsonPayload('{"a":"123456"}', { maxBytes: 5 });
    } catch (err) {
      expect((err as JsonGuardError).code).toBe("PAYLOAD_TOO_LARGE");
    }
  });

  it("rejects payloads exceeding maxDepth", () => {
    const deep = '{"a":{"b":{"c":1}}}';
    expect(() => guardJsonPayload(deep, { maxDepth: 2 })).toThrowError(JsonGuardError);
    try {
      guardJsonPayload(deep, { maxDepth: 2 });
    } catch (err) {
      expect((err as JsonGuardError).code).toBe("MAX_DEPTH_EXCEEDED");
    }
  });

  it("rejects payloads exceeding maxKeys", () => {
    const manyKeys = '{"a":1,"b":2,"c":3}';
    expect(() => guardJsonPayload(manyKeys, { maxKeys: 2 })).toThrowError(JsonGuardError);
    try {
      guardJsonPayload(manyKeys, { maxKeys: 2 });
    } catch (err) {
      expect((err as JsonGuardError).code).toBe("MAX_KEYS_EXCEEDED");
    }
  });

  it("rejects __proto__, constructor, and prototype keys", () => {
    expect(isPrototypePollutionKey("__proto__")).toBe(true);
    expect(isPrototypePollutionKey("constructor")).toBe(true);
    expect(isPrototypePollutionKey("prototype")).toBe(true);
    expect(isPrototypePollutionKey("title")).toBe(false);

    for (const key of ["__proto__", "constructor", "prototype"]) {
      const payload = `{"${key}":{"polluted":true}}`;
      expect(() => guardJsonPayload(payload)).toThrowError(JsonGuardError);
    }
  });

  it("assertSafeJsonObject validates already-parsed objects", () => {
    expect(() => assertSafeJsonObject({ ok: true, nested: { x: 1 } })).not.toThrow();
    expect(() => assertSafeJsonObject({ constructor: { prototype: {} } })).toThrowError(
      JsonGuardError,
    );
  });

  it("scales the key budget for array (bulk) payloads only", () => {
    expect(jsonGuardOptionsForPayload({ title: "single" })).toBeUndefined();
    // Small arrays keep the strict single-object floor.
    expect(jsonGuardOptionsForPayload([{ title: "one" }])?.maxKeys).toBe(2000);
    // Bulk chunks earn a per-item budget (500 × 64 = 32,000).
    expect(jsonGuardOptionsForPayload(Array.from({ length: 500 }, () => ({})))?.maxKeys).toBe(
      32_000,
    );
    // ...clamped at the hard array ceiling.
    expect(jsonGuardOptionsForPayload(Array.from({ length: 2000 }, () => ({})))?.maxKeys).toBe(
      64_000,
    );
  });

  it("admits a 500-row bulk payload above the flat single-object key cap", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      title: `Row ${i}`,
      slug: `row-${i}`,
      status: "draft",
      count: i,
      views: i,
      tags: ["benchmark"],
      seo: { title: "t", description: "d" },
      content: "body",
    }));
    // ~5,500 keys: the default 2,000-key cap rejects the chunk...
    expect(() => assertSafeJsonObject(rows)).toThrowError(JsonGuardError);
    // ...the bulk-aware budget admits it.
    expect(() => assertSafeJsonObject(rows, jsonGuardOptionsForPayload(rows))).not.toThrow();
  });

  it("still rejects a bulk array above the hard key ceiling", () => {
    const wide = Array.from({ length: 1001 }, () =>
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`k${i}`, i])),
    );
    expect(() => assertSafeJsonObject(wide, jsonGuardOptionsForPayload(wide))).toThrowError(
      JsonGuardError,
    );
  });
});
