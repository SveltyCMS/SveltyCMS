/**
 * @file tests/unit/plugins/smart-importer-json-detect.test.ts
 * @description A plain JSON array / `{ data: [...] }` must be a generic JSON
 * import, not Sanity or Strapi. The provider-specific formats are only chosen
 * when their own markers are present.
 */

import { describe, expect, it } from "vitest";
import { detectJsonFormat } from "@src/plugins/smart-importer/json-detect";

describe("detectJsonFormat", () => {
  it("treats a plain array as generic JSON and derives fields from its keys", () => {
    const result = detectJsonFormat([
      { title: "Hello", body: "<p>Text</p>", slug: "hello", author: "Ada" },
    ]);

    expect(result.format).toBe("json");
    expect(result.fieldMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "title", target: "title" }),
        expect.objectContaining({ source: "body", target: "content" }),
        expect.objectContaining({ source: "slug", target: "slug" }),
        expect.objectContaining({ source: "author", target: "author" }),
      ]),
    );
  });

  it("treats a plain { data: [...] } wrapper as generic JSON", () => {
    const result = detectJsonFormat({ data: [{ title: "Hello", content: "Text" }] });

    expect(result.format).toBe("json");
    expect(result.fieldMappings.some((mapping) => mapping.target === "title")).toBe(true);
  });

  it("keeps Sanity only when its NDJSON markers are present", () => {
    const result = detectJsonFormat([{ _id: "doc-1", _type: "post", title: "Hello" }]);
    expect(result.format).toBe("sanity");
  });

  it("keeps Strapi only when its wrapper markers are present", () => {
    const result = detectJsonFormat({
      data: [{ id: 1, attributes: { title: "Hello", content: "Text" } }],
      meta: { pagination: { page: 1 } },
    });
    expect(result.format).toBe("strapi");
  });
});
