/**
 * @file tests/unit/typegen/typegen.test.ts
 * @description Unit tests for the schema-driven type generator (`bun run typegen`).
 */

import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  canonicalWidgetName,
  collectionSlug,
  entryTypeName,
  generateTypegen,
  type TypegenSchema,
} from "@utils/typegen/typegen";
import { parseArgs } from "../../../scripts/typegen";

const posts: TypegenSchema = {
  _id: "posts",
  slug: "posts",
  fields: [
    { widget: { Name: "Input" }, label: "Title", db_fieldName: "title", required: true },
    { widget: { Name: "Slug" }, label: "Slug", db_fieldName: "slug" },
    {
      widget: { Name: "Select" },
      label: "Status",
      db_fieldName: "status",
      options: [
        { label: "Draft", value: "draft" },
        { label: "Published", value: "published" },
      ],
    },
    { widget: { Name: "Checkbox" }, label: "Featured", db_fieldName: "featured" },
    { widget: { Name: "Number" }, label: "Views", db_fieldName: "views" },
    { widget: { Name: "RichText" }, label: "Body", db_fieldName: "body", translated: true },
    { widget: { Name: "MediaUpload" }, label: "Cover", db_fieldName: "cover" },
    {
      widget: { Name: "MediaUpload" },
      label: "Gallery",
      db_fieldName: "gallery",
      multiupload: true,
    },
    { widget: { Name: "Relation" }, label: "Author", db_fieldName: "author", collection: "users" },
    {
      widget: { Name: "Relation" },
      label: "Coauthors",
      db_fieldName: "coauthors",
      collection: "users",
      multiple: true,
    },
    {
      widget: { Name: "Group" },
      label: "Meta",
      db_fieldName: "meta",
      fields: [
        { widget: { Name: "Input" }, label: "Meta title", db_fieldName: "metaTitle" },
        {
          widget: { Name: "Checkbox" },
          label: "No index",
          db_fieldName: "noIndex",
          required: true,
        },
      ],
    },
    {
      widget: { Name: "Repeater" },
      label: "Blocks",
      db_fieldName: "blocks",
      fields: [
        {
          widget: { Name: "Select" },
          label: "Kind",
          db_fieldName: "kind",
          options: [
            { label: "Text", value: "text" },
            { label: "Code", value: "code" },
          ],
        },
        { widget: { Name: "RichText" }, label: "Text", db_fieldName: "text" },
      ],
    },
  ],
};

describe("typegen", () => {
  it("maps widget aliases and widget objects to canonical widget names", () => {
    expect(canonicalWidgetName({ widget: "text" })).toBe("Input");
    expect(canonicalWidgetName({ widget: "textarea" })).toBe("Input");
    expect(canonicalWidgetName({ widget: { Name: "Input" } })).toBe("Input");
    expect(canonicalWidgetName({ widget: { Name: "RichText" } })).toBe("RichText");
    expect(canonicalWidgetName({ widget: { Name: "group" } })).toBe("Group");
    expect(canonicalWidgetName({ widget: { widgetId: "Select" } })).toBe("Select");
    expect(canonicalWidgetName({ widget: "SomeFutureWidget" })).toBe("SomeFutureWidget");
    expect(canonicalWidgetName({})).toBe("");
  });

  it("derives interface names and slugs safely", () => {
    expect(entryTypeName("posts")).toBe("PostsEntry");
    expect(entryTypeName("blog-posts")).toBe("BlogPostsEntry");
    expect(entryTypeName("blog_posts")).toBe("BlogPostsEntry");
    expect(entryTypeName("2026-reports")).toBe("_2026ReportsEntry");
    expect(entryTypeName("")).toBe("UnnamedEntry");
    expect(collectionSlug({ _id: "posts" })).toBe("posts");
    expect(collectionSlug({ _id: "old", slug: "posts" })).toBe("posts");
  });

  it("renders a full collection with system fields and a slug-keyed map", () => {
    const output = generateTypegen([posts]);

    expect(output).toContain("AUTO-GENERATED FILE - DO NOT EDIT.");
    expect(output).toContain("from 1 compiled collection schema.");
    expect(output).toContain("export interface PostsEntry extends SystemFields {");
    expect(output).toContain("  title: string;");
    expect(output).toContain("  slug?: string;");
    expect(output).toContain('  status?: "draft" | "published";');
    expect(output).toContain("  featured?: boolean;");
    expect(output).toContain("  views?: number;");
    expect(output).toContain("  body?: Localized<RichTextValue>;");
    expect(output).toContain("  cover?: EntryId;");
    expect(output).toContain("  gallery?: Array<EntryId>;");
    expect(output).toContain("  author?: EntryId;");
    expect(output).toContain("  coauthors?: Array<EntryId>;");
    expect(output).toContain("  meta?: {\n    metaTitle?: string;\n    noIndex: boolean;\n  };");
    expect(output).toContain(
      '  blocks?: Array<{\n    kind?: "text" | "code";\n    text?: RichTextValue;\n  }>;',
    );
    expect(output).toContain("export interface CollectionTypes {\n  posts: PostsEntry;\n}");
    expect(output).toContain("export type CollectionSlug = keyof CollectionTypes;");
    expect(output).toContain("export type EntryOf<C extends CollectionSlug> = CollectionTypes[C];");
    expect(output).toContain("export interface RichTextValue {");
    expect(output).toContain("export interface SeoData {");
    expect(output.endsWith("\n")).toBe(true);
  });

  it("emits numeric select options as literal types and arrays when multiple", () => {
    const output = generateTypegen([
      {
        slug: "items",
        fields: [
          {
            widget: { Name: "Select" },
            label: "Level",
            options: [
              { label: "One", value: 1 },
              { label: "Two", value: 2 },
            ],
            multiple: true,
          },
          { widget: { Name: "Select" }, label: "Free", db_fieldName: "free" },
        ],
      },
    ]);
    expect(output).toContain("  level?: Array<1 | 2>;");
    expect(output).toContain("  free?: string;");
  });

  it("handles the remaining widget families and falls back to unknown", () => {
    const output = generateTypegen([
      {
        slug: "misc",
        fields: [
          { widget: { Name: "Tags" }, db_fieldName: "tags" },
          { widget: { Name: "DateTime" }, db_fieldName: "publishedAt" },
          { widget: { Name: "ManyToMany" }, db_fieldName: "related" },
          { widget: { Name: "BlockBuilder" }, db_fieldName: "content" },
          { widget: { Name: "SEO" }, db_fieldName: "seo" },
          { widget: { Name: "Price" }, db_fieldName: "price" },
          { widget: { Name: "UnknownWidget" }, db_fieldName: "mystery" },
        ],
      },
    ]);
    expect(output).toContain("  tags?: Array<string>;");
    expect(output).toContain("  publishedAt?: ISODateString;");
    expect(output).toContain(
      "  related?: Array<EntryId | { id: EntryId; sort?: number; metadata?: Record<string, unknown> }>;",
    );
    expect(output).toContain("  content?: Array<BlockBuilderBlock>;");
    expect(output).toContain("  seo?: SeoData;");
    expect(output).toContain("  price?: PriceValue;");
    expect(output).toContain("  mystery?: unknown;");
  });

  it("derives property names like the runtime (db_fieldName, snake_case label, quoting, dedupe)", () => {
    const output = generateTypegen([
      {
        slug: "naming",
        fields: [
          { widget: { Name: "Input" }, label: "Meta Description" },
          { widget: { Name: "Input" }, label: "Meta Description" },
          { widget: { Name: "Input" }, db_fieldName: "weird-name", label: "Weird" },
          { widget: { Name: "Input" }, label: "Explicit", db_fieldName: "explicit_name" },
        ],
      },
    ]);
    expect(output).toContain("  meta_description?: string;");
    expect(output).toContain("  meta_description_2?: string;");
    expect(output).toContain('  "weird-name"?: string;');
    expect(output).toContain("  explicit_name?: string;");
  });

  it("is deterministic regardless of schema order and handles empty input", () => {
    const a = generateTypegen([posts, { slug: "pages", fields: [] }]);
    const b = generateTypegen([{ slug: "pages", fields: [] }, posts]);
    expect(a).toBe(b);
    expect(a.indexOf("PagesEntry")).toBeLessThan(a.indexOf("PostsEntry"));
    expect(a).toContain("from 2 compiled collection schemas.");

    const empty = generateTypegen([]);
    expect(empty).toContain("export interface CollectionTypes {\n}");
    expect(empty).toContain("from 0 compiled collection schemas.");
  });

  it("rejects duplicate slugs and interface-name collisions", () => {
    expect(() =>
      generateTypegen([
        { slug: "posts", fields: [] },
        { slug: "posts", fields: [] },
      ]),
    ).toThrow(/duplicate collection slug "posts"/);
    expect(() =>
      generateTypegen([
        { slug: "blog-posts", fields: [] },
        { slug: "blog_posts", fields: [] },
      ]),
    ).toThrow(/collide on type name "BlogPostsEntry"/);
  });
});

describe("typegen CLI arguments", () => {
  it("parses defaults and flags", () => {
    expect(parseArgs([])).toEqual({
      out: join("src", "types", "sveltycms-types.ts"),
      compiled: ".compiledCollections",
      check: false,
      stdout: false,
      help: false,
    });
    expect(parseArgs(["--check", "--out", "types.ts", "--compiled", "tmp/compiled"]).out).toBe(
      "types.ts",
    );
    expect(parseArgs(["--check", "--out", "types.ts", "--compiled", "tmp/compiled"]).compiled).toBe(
      "tmp/compiled",
    );
    expect(parseArgs(["--check"]).check).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("throws on unknown options and missing values", () => {
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown option "--bogus"/);
    expect(() => parseArgs(["--out"])).toThrow(/--out needs a value/);
  });
});
