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
  it.each([
    ["http://localhost:5180", "http://localhost:5180"],
    ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
    ["https://cms.example.com/admin", "https://cms.example.com"],
    ["  https://cms.example.com  ", "https://cms.example.com"],
    ["https://cms.example.com/", "https://cms.example.com"],
  ])("normalizes %s to the bare origin", (raw, expected) => {
    expect(normalizeProductionUrl(raw)).toBe(expected);
  });

  it.each([
    "ftp://cms.example.com",
    "javascript:alert(1)",
    "",
    "   ",
    undefined,
    null,
    123,
    "not a url",
    "localhost:5180",
  ])("rejects %s", (raw) => {
    expect(normalizeProductionUrl(raw)).toBeNull();
  });
});
