/**
 * @file tests/unit/typegen/content-type-generator.test.ts
 * @description Verifies the Vite-side `types.generated.ts` generator uses the typegen engine.
 */

import { describe, expect, it } from "vitest";
import { buildGeneratedSource } from "../../../scripts/generate-content-types";

describe("generate-content-types", () => {
  it("types collection fields through the typegen engine", () => {
    const source = buildGeneratedSource([
      {
        name: "posts",
        fields: [
          { widget: { Name: "Input" }, label: "Title", db_fieldName: "title" },
          {
            widget: { Name: "Select" },
            label: "Status",
            db_fieldName: "status",
            options: [{ value: "draft" }, { value: "published" }],
          },
          {
            widget: { Name: "Group" },
            label: "SEO",
            db_fieldName: "seo",
            fields: [{ widget: { Name: "Input" }, label: "Meta Title", db_fieldName: "metaTitle" }],
          },
        ],
      },
    ]);

    expect(source).toContain('export type ContentTypes = "posts" | (string & {});');
    expect(source).toContain("  posts: CollectionEntry & {");
    expect(source).toContain("    title: string;");
    expect(source).toContain('    status: "draft" | "published";');
    expect(source).toContain("    seo: {\n      metaTitle?: string;\n    };");
  });

  it("falls back to a loose map for collections without fields", () => {
    const source = buildGeneratedSource([{ name: "empty" }]);
    expect(source).toContain("  empty: CollectionEntry & Record<string, any>;");
  });
});
