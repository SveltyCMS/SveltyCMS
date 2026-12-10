/**
 * @file tests/unit/params/language-matcher.test.ts
 * @description Unit tests for `src/params/language.ts` route parameter matcher (PREVIEW-MIG-03).
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockPublicEnv } = vi.hoisted(() => ({
  mockPublicEnv: {
    AVAILABLE_CONTENT_LANGUAGES: ["en", "de"] as string[] | undefined,
  },
}));

vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: mockPublicEnv,
}));

import { match } from "../../../src/params/language";

describe("language param matcher", () => {
  beforeEach(() => {
    mockPublicEnv.AVAILABLE_CONTENT_LANGUAGES = ["en", "de"];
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
    mockPublicEnv.AVAILABLE_CONTENT_LANGUAGES = undefined;
    expect(match("en")).toBe(true);
    expect(match("impressum")).toBe(false);
  });
});
