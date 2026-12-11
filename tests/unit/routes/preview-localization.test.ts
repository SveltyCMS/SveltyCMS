/**
 * @file tests/unit/routes/preview-localization.test.ts
 * @description Live Preview form→iframe payload must be reduced to the current
 * content language, and rich-text field objects must become HTML strings.
 *
 * Without the reduction the site renders `[object Object]` for translated
 * fields because the whole multi-language entry is posted.
 */

import { describe, expect, it } from "vitest";
import { buildPreviewPayload } from "@src/plugins/editable-website/protocol";

const schema = {
  _id: "pages",
  name: "Pages",
  fields: [
    { db_fieldName: "title", translated: true, type: "text" },
    { db_fieldName: "body", translated: true, type: "richtext", widget: { Name: "RichText" } },
    { db_fieldName: "hero", translated: false, type: "richtext", widget: { Name: "RichText" } },
    { db_fieldName: "summary", translated: false, type: "text" },
  ],
};

const entry = {
  _id: "entry-1",
  title: { en: "Hello", de: "Hallo" },
  body: {
    en: { title: "Body", content: "<p>English</p>" },
    de: { title: "Inhalt", content: "<p>Deutsch</p>" },
  },
  hero: { title: "Hero", content: "<p>Always</p>" },
  summary: "Plain",
};

describe("buildPreviewPayload", () => {
  it("keeps only the current language for translated fields", () => {
    const payload = buildPreviewPayload(entry, "de", schema);

    expect(payload.title).toBe("Hallo");
    expect(payload.body).toBe("<p>Deutsch</p>");
    expect(payload.hero).toBe("<p>Always</p>");
    expect(payload.summary).toBe("Plain");
    expect(payload._id).toBe("entry-1");
  });

  it("never sends a multi-language object to the site renderer", () => {
    const payload = buildPreviewPayload(entry, "en", schema);

    expect(payload.title).toBe("Hello");
    expect(payload.body).toBe("<p>English</p>");
    expect(JSON.stringify(payload)).not.toContain('"languages"');
    expect(payload.body).not.toEqual(entry.body);
  });

  it("falls back to the source language when the requested one is absent", () => {
    const payload = buildPreviewPayload(entry, "fr", schema);
    expect(payload.title).toBe("Hello");
    expect(payload.body).toBe("<p>English</p>");
  });
});
