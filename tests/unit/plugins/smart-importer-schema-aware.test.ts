/**
 * @file tests/unit/plugins/smart-importer-schema-aware.test.ts
 * @description Target-schema-aware payload normalization: richtext remapping
 * (`content` → `body`) and required-field default backfill (`pageType: "static"`).
 */

import { describe, it, expect } from "vitest";
import type { Schema } from "@src/content/types";
import {
  extractSchemaFieldMeta,
  isRichtextWidget,
  normalizePayloadForSchema,
} from "@plugins/smart-importer/schema-aware";

/** Mirrors the website-starter `pages` schema: `body` richtext + `content` Svedit textarea. */
function pagesSchema(): Schema {
  return {
    fields: [
      { db_fieldName: "title", type: "input", widget: "text", required: true },
      { db_fieldName: "slug", type: "slug", widget: "slug", required: true },
      {
        db_fieldName: "pageType",
        type: "select",
        widget: "select",
        required: true,
        default: "static",
        options: ["static", "template"],
      },
      {
        db_fieldName: "template",
        type: "select",
        widget: "select",
        required: false,
        default: "default",
        options: ["homepage", "default", "search", "product-detail"],
      },
      { db_fieldName: "body", type: "richtext", widget: "richtext", required: false },
      { db_fieldName: "content", type: "textarea", widget: "text", required: false },
    ],
  };
}

describe("normalizePayloadForSchema", () => {
  it("moves compiled HTML from `content` onto the schema's richtext `body` field", () => {
    const result = normalizePayloadForSchema(
      { title: "About", slug: "about", content: "<p>Hello</p>" },
      pagesSchema(),
      [],
    );

    expect(result.body).toBe("<p>Hello</p>");
    // The Svedit `content` field must not receive raw HTML.
    expect(result.content).toBeUndefined();
  });

  it("backfills a required select default (pageType static) when no mapping supplies it", () => {
    const result = normalizePayloadForSchema(
      { title: "About", slug: "about", body: "<p>Hello</p>" },
      pagesSchema(),
      [],
    );

    expect(result.pageType).toBe("static");
  });

  it("does not overwrite a value already supplied for a required field", () => {
    const result = normalizePayloadForSchema(
      { title: "About", slug: "about", pageType: "template" },
      pagesSchema(),
      [],
    );

    expect(result.pageType).toBe("template");
  });

  it("leaves a declared richtext `body` value untouched", () => {
    const result = normalizePayloadForSchema(
      { title: "About", slug: "about", body: "<p>Body</p>" },
      pagesSchema(),
      [],
    );

    expect(result.body).toBe("<p>Body</p>");
    expect(result.content).toBeUndefined();
  });

  it("returns the original object when no schema is available", () => {
    const payload = { title: "About", content: "<p>Hello</p>" };
    const result = normalizePayloadForSchema(payload, null, []);
    expect(result).toBe(payload);
  });
});

describe("extractSchemaFieldMeta / isRichtextWidget", () => {
  it("detects richtext by widget name and type token", () => {
    expect(isRichtextWidget("RichText")).toBe(true);
    expect(isRichtextWidget("richtext")).toBe(true);
    expect(isRichtextWidget("html")).toBe(true);
    expect(isRichtextWidget("textarea")).toBe(false);
  });

  it("extracts field meta including required + default", () => {
    const meta = extractSchemaFieldMeta(pagesSchema());
    expect(meta.get("body")?.widgetName).toBe("richtext");
    expect(meta.get("pageType")?.required).toBe(true);
    expect(meta.get("pageType")?.hasDefault).toBe(true);
    expect(meta.get("pageType")?.defaultValue).toBe("static");
    expect(meta.get("template")?.required).toBe(false);
  });

  it("returns an empty map for a missing or fieldless schema", () => {
    expect(extractSchemaFieldMeta(null)).toEqual(new Map());
    expect(extractSchemaFieldMeta(undefined)).toEqual(new Map());
    expect(extractSchemaFieldMeta({ fields: [] })).toEqual(new Map());
  });
});
