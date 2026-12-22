/**
 * @file tests/unit/setup/setup-utils.test.ts
 * @description Unit tests for the setup URL normalizer.
 *
 * Setup seeds `HOST_PROD` with the vendor placeholder `https://sveltycms.com`.
 * The wizard must replace it with the operator's real origin on completion, and
 * never persist a malformed or non-http(s) value. `normalizeProductionUrl` is
 * the single gate deciding whether a wizard value is worth persisting.
 */

import { normalizeProductionUrl } from "@src/services/setup/setup-utils";
import { describe, expect, it } from "vitest";

describe("normalizeProductionUrl", () => {
  it("returns the bare origin of a valid http(s) URL", () => {
    expect(normalizeProductionUrl("http://localhost:5180")).toBe("http://localhost:5180");
    expect(normalizeProductionUrl("https://cms.example.com/admin")).toBe("https://cms.example.com");
    expect(normalizeProductionUrl("  https://cms.example.com  ")).toBe("https://cms.example.com");
  });

  it("rejects non-http(s) schemes", () => {
    expect(normalizeProductionUrl("ftp://cms.example.com")).toBeNull();
    expect(normalizeProductionUrl("javascript:alert(1)")).toBeNull();
  });

  it("rejects empty and non-string values", () => {
    expect(normalizeProductionUrl("")).toBeNull();
    expect(normalizeProductionUrl("   ")).toBeNull();
    expect(normalizeProductionUrl(undefined)).toBeNull();
    expect(normalizeProductionUrl(null)).toBeNull();
    expect(normalizeProductionUrl(123)).toBeNull();
  });

  it("rejects malformed URLs", () => {
    expect(normalizeProductionUrl("not a url")).toBeNull();
    expect(normalizeProductionUrl("localhost:5180")).toBeNull();
  });
});
