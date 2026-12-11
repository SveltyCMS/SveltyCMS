/**
 * @file tests/unit/widgets/rich-text-normalize.test.ts
 * @description Unit tests for RichText plain HTML string normalization (PREVIEW-MIG-06).
 */

import { describe, expect, it } from "vitest";
import {
  isSameHtml,
  normalizeHtml,
  normalizeRichTextValue,
} from "../../../src/widgets/core/rich-text/normalize-html";

describe("normalizeRichTextValue", () => {
  it("wraps a plain HTML string into { title: '', content }", () => {
    expect(normalizeRichTextValue("<p>Imported HTML</p>")).toEqual({
      title: "",
      content: "<p>Imported HTML</p>",
    });
  });

  it("preserves an existing RichTextData object", () => {
    expect(normalizeRichTextValue({ title: "Heading", content: "<p>Body</p>" })).toEqual({
      title: "Heading",
      content: "<p>Body</p>",
    });
  });

  it("normalizes null, undefined, or empty string to empty RichTextData", () => {
    expect(normalizeRichTextValue(null)).toEqual({ title: "", content: "" });
    expect(normalizeRichTextValue(undefined)).toEqual({ title: "", content: "" });
    expect(normalizeRichTextValue("")).toEqual({ title: "", content: "" });
  });
});

describe("rich-text sync comparison keeps images (MEDIA-02)", () => {
  it("does not strip an inserted <img> when comparing editor HTML", () => {
    const withImage =
      '<p>before</p><div style="float: unset"><img src="/files/a.jpg" alt="A"></div><p>after</p>';
    expect(normalizeHtml(withImage)).toContain("<img");
    expect(isSameHtml(withImage, "<p>before</p><p>after</p>")).toBe(false);
  });

  it("compares identical image HTML as equal", () => {
    const html = '<p>x</p><img src="/files/a.jpg" alt="A">';
    expect(isSameHtml(html, html)).toBe(true);
  });
});
