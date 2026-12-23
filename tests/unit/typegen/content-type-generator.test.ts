/**
 * @file tests/unit/typegen/content-type-generator.test.ts
 * @description Verifies the Vite-side `types.generated.ts` wrapper (`buildGeneratedSource`).
 *
 * This suite asserts only the wrapper-specific contracts — the `ContentTypes` string
 * union, the `CollectionEntry & { … }` intersection, the loose `Record<string, any>`
 * fallback, and name sanitization — rather than re-testing the shared typegen engine
 * (covered by `typegen.test.ts`). Fields are built with the shared `makeField` factory.
 *
 * Features:
 * - `ContentTypes` string-union + `(string & {})` fallback.
 * - `CollectionEntry & { … }` intersection and loose `Record<string, any>` fallback.
 * - Collection-name sanitization and multi-collection sorting.
 */

import { describe, expect, it } from "vitest";
import { buildGeneratedSource } from "../../../scripts/generate-content-types";
import { makeField } from "./fixtures";

describe("generate-content-types", () => {
  it("types collection fields through the typegen engine", () => {
    const source = buildGeneratedSource([
      {
        name: "posts",
        fields: [
          makeField({ widget: { Name: "Input" }, label: "Title", db_fieldName: "title" }),
          makeField({
            widget: { Name: "Select" },
            label: "Status",
            db_fieldName: "status",
            options: [{ value: "draft" }, { value: "published" }],
          }),
          makeField({
            widget: { Name: "Group" },
            label: "SEO",
            db_fieldName: "seo",
            fields: [
              makeField({
                widget: { Name: "Input" },
                label: "Meta Title",
                db_fieldName: "metaTitle",
              }),
            ],
          }),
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
    expect(source).toContain('export type ContentTypes = "empty" | (string & {});');
    expect(source).toContain("  empty: CollectionEntry & Record<string, any>;");
  });

  it("sorts multiple collections and emits an empty union for no collections", () => {
    const source = buildGeneratedSource([
      { name: "zeta", fields: [makeField({ widget: { Name: "Input" }, db_fieldName: "x" })] },
      { name: "alpha" },
    ]);
    expect(source).toContain('export type ContentTypes = "alpha" | "zeta" | (string & {});');
    expect(source).toContain("  alpha: CollectionEntry & Record<string, any>;");
    expect(source).toContain("  zeta: CollectionEntry & {");
    expect(source).toContain("    x: string;");

    const empty = buildGeneratedSource([]);
    expect(empty).toContain("export type ContentTypes = (string & {});");
  });

  it("sanitizes collection names into the union key and map key", () => {
    const source = buildGeneratedSource([{ name: "blog posts", fields: [] }]);
    expect(source).toContain('export type ContentTypes = "blog_posts" | (string & {});');
    expect(source).toContain("  blog_posts: CollectionEntry & Record<string, any>;");
  });
});
