/**
 * @file tests/unit/utils/tenant-header-override.server.test.ts
 * @description Boundary helpers for the test-mode tenant header override.
 */

import { describe, expect, it } from "vitest";
import {
  readRawTestTenantHeader,
  readTenantHeaderOverride,
  readTestBypassTenantHeader,
  sanitizeTenantHeaderValue,
} from "@utils/tenant-header-override.server";

function getter(headers: Record<string, string>) {
  return (name: string) => headers[name] ?? null;
}

describe("tenant-header-override boundary", () => {
  it("readTenantHeaderOverride prefers x-test-tenant-id over x-tenant-id", () => {
    expect(
      readTenantHeaderOverride(
        getter({ "x-test-tenant-id": "tenant-test", "x-tenant-id": "tenant-plain" }),
      ),
    ).toBe("tenant-test");
    expect(readTenantHeaderOverride(getter({ "x-tenant-id": "tenant-plain" }))).toBe(
      "tenant-plain",
    );
  });

  it("readTenantHeaderOverride rejects null literal, empty and non-slug values", () => {
    expect(readTenantHeaderOverride(getter({ "x-test-tenant-id": "null" }))).toBeNull();
    expect(readTenantHeaderOverride(getter({ "x-test-tenant-id": "" }))).toBeNull();
    expect(readTenantHeaderOverride(getter({ "x-test-tenant-id": "a b" }))).toBeNull();
    expect(readTenantHeaderOverride(getter({ "x-test-tenant-id": "../admin" }))).toBeNull();
    expect(readTenantHeaderOverride(getter({}))).toBeNull();
  });

  it("readTestBypassTenantHeader prefers x-tenant-id and validates the slug", () => {
    expect(
      readTestBypassTenantHeader(
        getter({ "x-test-tenant-id": "tenant-test", "x-tenant-id": "tenant-plain" }),
      ),
    ).toBe("tenant-plain");
    expect(readTestBypassTenantHeader(getter({}))).toBeNull();
    expect(readTestBypassTenantHeader(getter({ "x-tenant-id": "null" }))).toBeNull();
  });

  it("readRawTestTenantHeader returns the raw header value for the explicit-null check", () => {
    expect(readRawTestTenantHeader(getter({ "x-test-tenant-id": "null" }))).toBe("null");
    expect(readRawTestTenantHeader(getter({ "x-tenant-id": "tenant-plain" }))).toBeNull();
  });

  it("sanitizeTenantHeaderValue accepts plain slugs only", () => {
    expect(sanitizeTenantHeaderValue("tenant-a_1")).toBe("tenant-a_1");
    expect(sanitizeTenantHeaderValue(null)).toBeNull();
    expect(sanitizeTenantHeaderValue("null")).toBeNull();
  });
});
