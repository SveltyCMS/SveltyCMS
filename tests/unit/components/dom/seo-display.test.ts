/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/seo-display.test.ts
 * @description SEO display must resolve the translated `{ en: SeoData }` map
 * before reading the keyword (round-1: list showed “No SEO data”).
 */

import { describe, expect, it } from "vitest";
import SeoDisplay from "@widgets/custom/seo/display.svelte";
import { renderComponent, settle } from "./render";

const seo = (focusKeyword: string, title: string) => ({
  focusKeyword,
  title,
  description: `${title} description`,
  canonicalUrl: "",
  ogTitle: "",
  ogDescription: "",
  ogImage: "",
  twitterTitle: "",
  twitterDescription: "",
  twitterImage: "",
  twitterCard: "summary" as const,
  robotsMeta: "index, follow",
  schemaMarkup: "",
});

describe("SEO display", () => {
  it("reads a flat SeoData value", async () => {
    const { target, cleanup } = renderComponent(SeoDisplay, {
      value: seo("alpha", "Alpha"),
    });
    try {
      await settle();
      expect(target.textContent).toContain("Keyword: alpha");
    } finally {
      cleanup();
    }
  });

  it("resolves a translated locale map instead of saying No SEO data", async () => {
    const { target, cleanup } = renderComponent(SeoDisplay, {
      field: { translated: true },
      value: { en: seo("alpha", "Alpha"), de: seo("beta", "Beta") },
    });
    try {
      await settle();
      expect(target.textContent).toContain("Keyword: alpha");
      expect(target.textContent).not.toContain("No SEO data");
    } finally {
      cleanup();
    }
  });
});
