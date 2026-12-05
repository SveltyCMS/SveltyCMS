/**
 * @file tests/unit/api/field-redaction-gate.test.ts
 * @description Unit tests for the dispatcher's FLAC turbo-cache gate.
 *
 * The dispatcher must not warm its raw (pre-redaction) body for a collection
 * response whose role has a FIELD_PERMISSIONS policy; otherwise the next cache
 * hit serves fields the caller may not read.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getAllowedFieldSet: vi.fn() }));

vi.mock("@src/services/security/field-permission-service", () => ({
  getAllowedFieldSet: mocks.getAllowedFieldSet,
}));

import { responseRequiresFieldRedaction } from "../../../src/routes/api/[...path]/field-redaction-gate";

describe("responseRequiresFieldRedaction", () => {
  beforeEach(() => {
    mocks.getAllowedFieldSet.mockReset();
  });

  it("never blocks admins", () => {
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["title"]));
    expect(
      responseRequiresFieldRedaction(["collections", "posts", "list"], { role: "editor" }, true),
    ).toBe(false);
    expect(mocks.getAllowedFieldSet).not.toHaveBeenCalled();
  });

  it("ignores non-collection namespaces", () => {
    expect(responseRequiresFieldRedaction(["settings"], { role: "editor" }, false)).toBe(false);
    expect(responseRequiresFieldRedaction(["workflows"], { role: "editor" }, false)).toBe(false);
    expect(mocks.getAllowedFieldSet).not.toHaveBeenCalled();
  });

  it("returns false when the role has no field policy", () => {
    mocks.getAllowedFieldSet.mockReturnValue(null);
    expect(
      responseRequiresFieldRedaction(["collections", "posts", "list"], { role: "editor" }, false),
    ).toBe(false);
  });

  it("returns false when the segment carries no collection id", () => {
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["title"]));
    expect(responseRequiresFieldRedaction(["collections"], { role: "editor" }, false)).toBe(false);
  });

  it("returns true when a restricted field policy applies", () => {
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["title"]));
    expect(
      responseRequiresFieldRedaction(["collections", "posts", "list"], { role: "editor" }, false),
    ).toBe(true);
    expect(mocks.getAllowedFieldSet).toHaveBeenCalledWith("posts", "editor");
  });

  it("treats the content namespace the same as collections", () => {
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["title"]));
    expect(
      responseRequiresFieldRedaction(["content", "posts", "entry-1"], { role: "editor" }, false),
    ).toBe(true);
  });

  it("handles an undefined user without bypassing the policy", () => {
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["title"]));
    expect(responseRequiresFieldRedaction(["collections", "posts"], undefined, false)).toBe(true);
    expect(mocks.getAllowedFieldSet).toHaveBeenCalledWith("posts", undefined);
  });
});
