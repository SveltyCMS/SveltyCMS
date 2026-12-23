/**
 * @file tests/unit/setup/language-packs.test.ts
 * @description EU + Arabic catalogs seed with EN key parity and non-empty critical copy.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTextDirection } from "@utils/string";

const LOCALES = ["en", "de", "fr", "es", "it", "nl", "pl", "ar"] as const;

const messagesDir = join(process.cwd(), "src/messages");

function readCatalog(locale: string): Record<string, string> {
  return JSON.parse(readFileSync(join(messagesDir, `${locale}.json`), "utf8")) as Record<
    string,
    string
  >;
}

/** Computed once and reused by the parity and non-empty assertions. */
const EN_KEYS = Object.keys(readCatalog("en")).sort();

/** Admin copy every catalog must ship with a real (non-empty) translation. */
const CRITICAL_KEYS = [
  "setup_heading_title",
  "setup_button_complete",
  "setup_help_admin_password",
] as const;

describe("system language packs", () => {
  it("ships EN/DE plus seeded EU and AR catalogs with matching keys", () => {
    expect(EN_KEYS.length).toBeGreaterThan(100);

    for (const locale of LOCALES) {
      expect(Object.keys(readCatalog(locale)).sort()).toEqual(EN_KEYS);
    }

    const settings = JSON.parse(
      readFileSync(join(process.cwd(), "project.inlang/settings.json"), "utf8"),
    ) as { locales: string[] };
    expect(settings.locales).toEqual([...LOCALES]);
  });

  it("ships non-empty critical copy in every catalog", () => {
    for (const locale of LOCALES) {
      const catalog = readCatalog(locale);
      for (const key of CRITICAL_KEYS) {
        expect(catalog[key], `${locale}:${key} missing`).toBeTruthy();
        expect(catalog[key].trim().length, `${locale}:${key} empty`).toBeGreaterThan(0);
      }
    }
  });

  it.each([
    ["ar", "rtl"],
    ["en", "ltr"],
    ["de", "ltr"],
    ["fr", "ltr"],
    ["es", "ltr"],
    ["it", "ltr"],
    ["nl", "ltr"],
    ["pl", "ltr"],
  ])("marks %s as %s", (locale, direction) => {
    expect(getTextDirection(locale)).toBe(direction);
  });
});
