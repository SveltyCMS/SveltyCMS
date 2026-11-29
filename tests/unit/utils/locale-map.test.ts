/**
 * @file tests/unit/utils/locale-map.test.ts
 * @description Unit tests for locale-map unwrap helpers.
 */

import { describe, expect, it } from "vitest";
import { isLocaleMap, unwrapLocaleLayers } from "@utils/locale-map";

describe("isLocaleMap", () => {
  it("accepts objects whose keys are locale tags (including script subtags)", () => {
    expect(isLocaleMap({ en: "Hello", de: "Hallo" })).toBe(true);
    expect(isLocaleMap({ "en-US": "Hello" })).toBe(true);
    expect(isLocaleMap({ "zh-Hans": "你好", "zh-Hans-CN": "你好" })).toBe(true);
  });

  it("rejects payloads, arrays, empty objects, dates, and mixed/hyphenated field keys", () => {
    expect(isLocaleMap({ title: "Hello", description: "World" })).toBe(false);
    expect(isLocaleMap(["en"])).toBe(false);
    expect(isLocaleMap({})).toBe(false);
    expect(isLocaleMap(new Date())).toBe(false);
    expect(isLocaleMap({ en: "Hello", title: "Nope" })).toBe(false);
    expect(isLocaleMap({ "is-open": true, "to-date": "2026-11-29" })).toBe(false);
  });
});

describe("unwrapLocaleLayers", () => {
  it("returns primitives unchanged", () => {
    expect(unwrapLocaleLayers("Hello", "en")).toBe("Hello");
    expect(unwrapLocaleLayers(null, "en")).toBeNull();
  });

  it("unwraps a single locale map", () => {
    expect(unwrapLocaleLayers({ en: "Hello", de: "Hallo" }, "de")).toBe("Hallo");
  });

  it("unwraps accidental double-wraps", () => {
    expect(unwrapLocaleLayers({ en: { en: "Hello" } }, "en")).toBe("Hello");
  });

  it("unwraps until a structured payload is reached", () => {
    const payload = { title: "Page", description: "Meta" };
    expect(
      unwrapLocaleLayers({ en: payload }, "en", {
        stop: (current) =>
          Boolean(current && typeof current === "object" && "title" in (current as object)),
      }),
    ).toEqual(payload);
  });

  it("falls back to the first non-empty value when the requested lang is empty", () => {
    expect(unwrapLocaleLayers({ en: "", de: "Hallo" }, "en")).toBe("Hallo");
  });

  it("returns the first key's value when all locale values are empty", () => {
    expect(unwrapLocaleLayers({ en: "", de: null }, "en")).toBe("");
  });
});
