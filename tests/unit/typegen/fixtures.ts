/**
 * @file tests/unit/typegen/fixtures.ts
 * @description Shared compiled-schema fixtures and factories for the typegen unit suites.
 *
 * The schema-driven type generator (`src/utils/typegen/typegen.ts`) is pure, so a
 * single rich `posts` fixture plus tiny factories keeps the engine and Vite-wrapper
 * suites from drifting apart. `FieldOverrides` widens `db_fieldName`/`label` to
 * accept `null` (falsy at runtime, exercised by the safe-naming invariant tests).
 *
 * Features:
 * - `makeField` factory for `TypegenField` shapes (with a widened `db_fieldName`/`label`).
 * - `makeCollection` factory for `TypegenSchema` shapes.
 * - Rich `posts` fixture covering every widget family and nesting shape.
 */

import type { TypegenField, TypegenSchema } from "@utils/typegen/typegen";

/** Field overrides accepted by `makeField`; `db_fieldName`/`label` may be `null` (falsy). */
export type FieldOverrides = {
  widget?: TypegenField["widget"];
  type?: TypegenField["type"];
  label?: string | null;
  db_fieldName?: string | null;
  required?: TypegenField["required"];
  translated?: TypegenField["translated"];
  multiple?: TypegenField["multiple"];
  multiupload?: TypegenField["multiupload"];
  options?: TypegenField["options"];
  fields?: TypegenField[];
  [key: string]: unknown;
};

/** Build a compiled-schema field; unknown extra keys (`collection`, …) pass through. */
export function makeField(overrides: FieldOverrides = {}): TypegenField {
  return overrides as unknown as TypegenField;
}

/** Build a compiled collection schema; `slug` defaults to `collection`. */
export function makeCollection(overrides: Partial<TypegenSchema> = {}): TypegenSchema {
  return { slug: "collection", fields: [], ...overrides };
}

/** Rich `posts` collection exercising every widget family, nesting, and optionality. */
export const posts: TypegenSchema = {
  _id: "posts",
  slug: "posts",
  fields: [
    makeField({ widget: { Name: "Input" }, label: "Title", db_fieldName: "title", required: true }),
    makeField({ widget: { Name: "Slug" }, label: "Slug", db_fieldName: "slug" }),
    makeField({
      widget: { Name: "Select" },
      label: "Status",
      db_fieldName: "status",
      options: [
        { label: "Draft", value: "draft" },
        { label: "Published", value: "published" },
      ],
    }),
    makeField({ widget: { Name: "Checkbox" }, label: "Featured", db_fieldName: "featured" }),
    makeField({ widget: { Name: "Number" }, label: "Views", db_fieldName: "views" }),
    makeField({
      widget: { Name: "RichText" },
      label: "Body",
      db_fieldName: "body",
      translated: true,
    }),
    makeField({ widget: { Name: "MediaUpload" }, label: "Cover", db_fieldName: "cover" }),
    makeField({
      widget: { Name: "MediaUpload" },
      label: "Gallery",
      db_fieldName: "gallery",
      multiupload: true,
    }),
    makeField({
      widget: { Name: "Relation" },
      label: "Author",
      db_fieldName: "author",
      collection: "users",
    }),
    makeField({
      widget: { Name: "Relation" },
      label: "Coauthors",
      db_fieldName: "coauthors",
      collection: "users",
      multiple: true,
    }),
    makeField({
      widget: { Name: "Group" },
      label: "Meta",
      db_fieldName: "meta",
      fields: [
        makeField({ widget: { Name: "Input" }, label: "Meta title", db_fieldName: "metaTitle" }),
        makeField({
          widget: { Name: "Checkbox" },
          label: "No index",
          db_fieldName: "noIndex",
          required: true,
        }),
      ],
    }),
    makeField({
      widget: { Name: "Repeater" },
      label: "Blocks",
      db_fieldName: "blocks",
      fields: [
        makeField({
          widget: { Name: "Select" },
          label: "Kind",
          db_fieldName: "kind",
          options: [
            { label: "Text", value: "text" },
            { label: "Code", value: "code" },
          ],
        }),
        makeField({ widget: { Name: "RichText" }, label: "Text", db_fieldName: "text" }),
      ],
    }),
  ],
};
