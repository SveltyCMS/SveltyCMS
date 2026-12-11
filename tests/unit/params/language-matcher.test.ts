/**
 * @file tests/unit/params/language-matcher.test.ts
 * @description Unit tests for `src/params/language.ts` route parameter matcher (PREVIEW-MIG-03).
 */

import { beforeEach, describe, expect, it } from "vitest";

import { match, setConfiguredLanguages } from "../../../src/params/language";

describe("language param matcher", () => {
  beforeEach(() => {
    setConfiguredLanguages(["en", "de"]);
  });

  it("matches configured language codes", () => {
    expect(match("en")).toBe(true);
    expect(match("de")).toBe(true);
  });

  it("rejects public site slugs like impressum and privacy", () => {
    expect(match("impressum")).toBe(false);
    expect(match("privacy")).toBe(false);
    expect(match("fr")).toBe(false);
  });

  it("falls back to ['en'] when AVAILABLE_CONTENT_LANGUAGES is unset", () => {
    setConfiguredLanguages(null);
    expect(match("en")).toBe(true);
    expect(match("impressum")).toBe(false);
    expect(match("de")).toBe(false);
  });
});
