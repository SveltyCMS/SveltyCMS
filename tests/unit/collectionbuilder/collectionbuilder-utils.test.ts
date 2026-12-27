/**
 * @file tests/unit/collectionbuilder/collectionbuilder-utils.test.ts
 * @description Unit tests for collection builder utility functions.
 *
 * Validates tree traversal, slug generation, and deduplication logic.
 */

import { describe, it, expect } from "vitest";
import type { ContentNodeInput, ContentNodeOperation } from "@src/content/types";
import {
  findDuplicateDatabaseFieldNames,
  getDescendantIds,
  labelToDbFieldName,
  parseIdList,
  parseJsonArray,
  parseOperations,
  sanitizeFieldSchemaSettings,
  serializeCollectionFieldsPayload,
  uniqueDbFieldName,
  uniquePathForCategory,
  widgetConfigKeys,
  normalizeWidgetFlags,
  validateFieldSchema,
  validateMinimumCollectionFields,
  validateRelationTargets,
  validateStructureOperation,
} from "@src/routes/(app)/config/collectionbuilder/collectionbuilder-utils";

const field = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  label: "Title",
  db_fieldName: "title",
  widget: { Name: "Input", key: "Input" },
  ...overrides,
});

const nodeOp = (type: ContentNodeOperation["type"], node: Partial<ContentNodeInput>) =>
  ({ type, node: { path: "/x", ...node } }) as ContentNodeOperation;

describe("Collection Builder Utilities", () => {
  describe("getDescendantIds", () => {
    it("returns the category ID itself when no children", () => {
      const flat = [{ _id: "cat-1", parentId: undefined }];
      expect(getDescendantIds("cat-1", flat)).toEqual(["cat-1"]);
    });

    it("returns category + direct children", () => {
      const flat = [
        { _id: "cat-1", parentId: undefined },
        { _id: "col-a", parentId: "cat-1" },
        { _id: "col-b", parentId: "cat-1" },
      ];
      const result = getDescendantIds("cat-1", flat);
      expect(result).toContain("cat-1");
      expect(result).toContain("col-a");
      expect(result).toContain("col-b");
    });

    it("traverses 3 levels deep", () => {
      const flat = [
        { _id: "cat-1", parentId: undefined },
        { _id: "cat-2", parentId: "cat-1" },
        { _id: "col-x", parentId: "cat-2" },
      ];
      expect(getDescendantIds("cat-1", flat).length).toBe(3);
    });

    it("does not include unrelated nodes", () => {
      const flat = [
        { _id: "cat-1", parentId: undefined },
        { _id: "cat-2", parentId: undefined },
        { _id: "col-a", parentId: "cat-1" },
      ];
      expect(getDescendantIds("cat-1", flat)).not.toContain("cat-2");
    });

    it("handles empty flat list", () => {
      expect(getDescendantIds("nonexistent", [])).toEqual(["nonexistent"]);
    });
  });

  describe("uniquePathForCategory", () => {
    it("generates a clean path from name", () => {
      expect(uniquePathForCategory("Blog Posts")).toBe("/blog-posts");
    });

    it("removes special characters", () => {
      expect(uniquePathForCategory("Hello! World? #2024")).toBe("/hello-world-2024");
    });

    it("deduplicates against existing paths", () => {
      expect(uniquePathForCategory("Blog", new Set(["/blog"]))).toBe("/blog-1");
    });

    it("increments counter for multiple duplicates", () => {
      expect(uniquePathForCategory("Blog", new Set(["/blog", "/blog-1"]))).toBe("/blog-2");
    });

    it("returns '/category' for empty name", () => {
      expect(uniquePathForCategory("")).toBe("/category");
    });
  });

  describe("parseJsonArray", () => {
    it("parses a JSON array", () => {
      expect(parseJsonArray('["a","b"]')).toEqual(["a", "b"]);
    });

    it("returns null for invalid JSON or non-arrays", () => {
      expect(parseJsonArray("not-json")).toBeNull();
      expect(parseJsonArray('{"a":1}')).toBeNull();
      expect(parseJsonArray(null)).toBeNull();
    });
  });

  describe("parseIdList", () => {
    it("accepts uuid and slug ids", () => {
      expect(parseIdList(["cat-1", "posts.abc"])).toEqual(["cat-1", "posts.abc"]);
    });

    it("rejects empty strings, traversal, and oversized lists", () => {
      expect(parseIdList(["../etc"])).toBeNull();
      expect(parseIdList([""])).toBeNull();
      expect(parseIdList(null)).toBeNull();
      expect(parseIdList(Array.from({ length: 201 }, () => "a"))).toBeNull();
    });
  });

  describe("parseOperations", () => {
    it("accepts a valid create operation", () => {
      const parsed = parseOperations([
        { type: "create", node: { path: "/blog", name: "Blog", nodeType: "category" } },
      ]);
      expect(parsed).toHaveLength(1);
      expect(parsed?.[0].type).toBe("create");
    });

    it("rejects unknown types and nodes without a path", () => {
      expect(parseOperations([{ type: "explode", node: { path: "/x" } }])).toBeNull();
      expect(parseOperations([{ type: "create", node: { name: "X" } }])).toBeNull();
      expect(parseOperations("nope")).toBeNull();
    });
  });

  describe("findDuplicateDatabaseFieldNames", () => {
    it("returns empty array when all field names are unique", () => {
      const fields = [
        { db_fieldName: "title", widget: "input" },
        { db_fieldName: "description", widget: "textarea" },
        { db_fieldName: "price", widget: "number" },
      ];
      expect(findDuplicateDatabaseFieldNames(fields)).toEqual([]);
    });

    it("detects case-insensitive duplicate db_fieldName values", () => {
      const fields = [
        { db_fieldName: "title", widget: "input" },
        { db_fieldName: "Title", widget: "input" },
        { db_fieldName: "slug", widget: "slug" },
      ];
      expect(findDuplicateDatabaseFieldNames(fields)).toEqual(["title"]);
    });

    it("handles fallback to name property", () => {
      const fields = [
        { name: "author", widget: "input" },
        { db_fieldName: "author", widget: "relation" },
      ];
      expect(findDuplicateDatabaseFieldNames(fields)).toEqual(["author"]);
    });

    it("returns multiple duplicate keys when several fields collide", () => {
      const fields = [
        { db_fieldName: "tag", widget: "input" },
        { db_fieldName: "tag", widget: "input" },
        { db_fieldName: "category", widget: "select" },
        { db_fieldName: "category", widget: "select" },
      ];
      const duplicates = findDuplicateDatabaseFieldNames(fields);
      expect(duplicates).toContain("tag");
      expect(duplicates).toContain("category");
    });
  });

  describe("validateMinimumCollectionFields", () => {
    it("rejects a field-less collection in every payload shape", () => {
      expect(validateMinimumCollectionFields([])).toMatchObject({ ok: false });
      expect(validateMinimumCollectionFields({})).toMatchObject({ ok: false });
      expect(validateMinimumCollectionFields(undefined)).toMatchObject({ ok: false });
    });

    it("accepts one well-formed field (array and field-map shapes)", () => {
      expect(validateMinimumCollectionFields([field()])).toEqual({ ok: true });
      expect(validateMinimumCollectionFields({ "0": field() })).toEqual({ ok: true });
    });

    it("rejects a field without a database field name", () => {
      const result = validateMinimumCollectionFields([field({ db_fieldName: "  " })]);
      expect(result).toEqual({
        ok: false,
        message: "Field 1 (“Title”) needs a database field name (db_fieldName) before saving.",
      });
    });

    it("falls back to the field `name` for identity", () => {
      expect(
        validateMinimumCollectionFields([{ name: "title", widget: { Name: "Input" } }]),
      ).toEqual({ ok: true });
    });

    it("rejects a field without a widget/type and accepts a bare `type`", () => {
      expect(validateMinimumCollectionFields([field({ widget: {} })])).toEqual({
        ok: false,
        message: "Field “title” needs a widget (type) before saving.",
      });
      expect(validateMinimumCollectionFields([{ db_fieldName: "title", type: "text" }])).toEqual({
        ok: true,
      });
    });

    it("rejects non-object field entries", () => {
      expect(validateMinimumCollectionFields(["title"])).toMatchObject({ ok: false });
    });

    it("fails validation when fields share database identifiers", () => {
      const fields = [
        { db_fieldName: "email", widget: "input" },
        { db_fieldName: "email", widget: "email" },
      ];
      const result = validateMinimumCollectionFields(fields);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain('Duplicate database field name: "email"');
      }
    });

    it("passes validation when all fields are properly formed and distinct", () => {
      const fields = [
        { db_fieldName: "first_name", widget: "input" },
        { db_fieldName: "last_name", widget: "input" },
      ];
      const result = validateMinimumCollectionFields(fields);
      expect(result.ok).toBe(true);
    });
  });

  describe("validateStructureOperation", () => {
    it("requires a non-empty path", () => {
      expect(
        validateStructureOperation(
          nodeOp("create", { name: "Blog", nodeType: "category", path: "  " }),
        ),
      ).toBe("A structure node needs a path before it can be saved.");
    });

    it("requires a name for create/rename/update", () => {
      expect(validateStructureOperation(nodeOp("create", { name: "", nodeType: "category" }))).toBe(
        "A category needs a name before it can be saved.",
      );
      expect(
        validateStructureOperation(nodeOp("rename", { name: "  ", nodeType: "collection" })),
      ).toBe("A collection node needs a name before it can be saved.");
      expect(
        validateStructureOperation(nodeOp("update", { name: "", nodeType: "collection" })),
      ).toBe("A collection node needs a name before it can be saved.");
    });

    it("allows path-only move/delete ops", () => {
      expect(validateStructureOperation(nodeOp("move", {}))).toBeNull();
      expect(validateStructureOperation(nodeOp("delete", {}))).toBeNull();
    });

    it("accepts a named create", () => {
      expect(
        validateStructureOperation(nodeOp("create", { name: "Blog", nodeType: "category" })),
      ).toBeNull();
    });
  });

  describe("sanitizeFieldSchemaSettings & serializeCollectionFieldsPayload (ENTRY-01)", () => {
    it("strips empty strings, null, undefined, and 0 for unset optional settings", () => {
      const cleaned = sanitizeFieldSchemaSettings({
        label: "Title",
        db_fieldName: "title",
        widget: { Name: "Input", key: "Input" },
        required: false,
        placeholder: "",
        helper: null,
        default: undefined,
        minLength: 0,
        maxLength: 0,
        min: null,
        max: "",
        validation: {
          minLength: 0,
          maxLength: null,
          pattern: "",
        },
      });
      expect(cleaned.label).toBe("Title");
      expect(cleaned.db_fieldName).toBe("title");
      expect(cleaned.required).toBe(false);
      expect("placeholder" in cleaned).toBe(false);
      expect("helper" in cleaned).toBe(false);
      expect("default" in cleaned).toBe(false);
      expect("minLength" in cleaned).toBe(false);
      expect("maxLength" in cleaned).toBe(false);
      expect("min" in cleaned).toBe(false);
      expect("max" in cleaned).toBe(false);
      expect("validation" in cleaned).toBe(false);
    });

    it("preserves non-zero numeric settings and valid validation rules", () => {
      const cleaned = sanitizeFieldSchemaSettings({
        label: "Count",
        db_fieldName: "count",
        min: 0,
        max: 10,
        minLength: 3,
        validation: { minLength: 3, pattern: "^[0-9]+$" },
      });
      expect(cleaned.min).toBe(0);
      expect(cleaned.max).toBe(10);
      expect(cleaned.minLength).toBe(3);
      expect(cleaned.validation).toEqual({ minLength: 3, pattern: "^[0-9]+$" });
    });

    it("serializes fields with unset optional settings stripped", () => {
      const json = serializeCollectionFieldsPayload([
        field({ placeholder: "", minLength: 0, helper: null }),
      ]);
      const parsed = JSON.parse(json) as Array<Record<string, unknown>>;
      expect(parsed).toHaveLength(1);
      expect("placeholder" in parsed[0]).toBe(false);
      expect("minLength" in parsed[0]).toBe(false);
      expect("helper" in parsed[0]).toBe(false);
    });
  });

  describe("validateFieldSchema (ENTRY-01)", () => {
    it("rejects missing label or db_fieldName", () => {
      const res = validateFieldSchema({ label: "  ", db_fieldName: "" });
      expect(res.ok).toBe(false);
      expect(res.errors.label).toBeDefined();
      expect(res.errors.db_fieldName).toBeDefined();
    });

    it("rejects minLength > maxLength and invalid regex pattern", () => {
      const res = validateFieldSchema({
        label: "Slug",
        db_fieldName: "slug",
        minLength: 10,
        maxLength: 5,
        pattern: "[unclosed",
      });
      expect(res.ok).toBe(false);
      expect(res.errors.minLength).toBeDefined();
      expect(res.errors.pattern).toBeDefined();
    });

    it("accepts a valid field schema", () => {
      const res = validateFieldSchema({
        label: "Title",
        db_fieldName: "title",
        minLength: 2,
        maxLength: 100,
        pattern: "^[a-z]+$",
      });
      expect(res.ok).toBe(true);
      expect(res.errors).toEqual({});
    });
  });
});

describe("labelToDbFieldName", () => {
  it("derives a single, lower-case identifier from the label", () => {
    expect(labelToDbFieldName("Name")).toBe("name");
    expect(labelToDbFieldName("Role")).toBe("role");
    expect(labelToDbFieldName("Bio")).toBe("bio");
    expect(labelToDbFieldName("Order")).toBe("order");
    expect(labelToDbFieldName("Team Member")).toBe("team_member");
    expect(labelToDbFieldName("  Photo  ")).toBe("photo");
  });

  it("never doubles the label into the name", () => {
    // Regression: the builder produced names like "namename", "rolerole".
    for (const label of ["Name", "Role", "Bio", "Order"]) {
      const name = labelToDbFieldName(label);
      expect(name).toBe(label.toLowerCase());
      expect(name).not.toBe(`${label.toLowerCase()}${label.toLowerCase()}`);
    }
  });

  it("transliterates umlauts and strips punctuation", () => {
    expect(labelToDbFieldName("Größe")).toBe("grosse");
    expect(labelToDbFieldName("Überschrift!")).toBe("uberschrift");
    expect(labelToDbFieldName("E-Mail Adresse")).toBe("email_adresse");
  });

  it("returns an empty string for labels without usable characters", () => {
    expect(labelToDbFieldName("")).toBe("");
    expect(labelToDbFieldName("   ")).toBe("");
    expect(labelToDbFieldName("!!!")).toBe("");
  });

  it("prefixes names that start with a digit", () => {
    expect(labelToDbFieldName("123")).toBe("f_123");
  });
});

describe("uniqueDbFieldName", () => {
  it("keeps the base name when it is free", () => {
    expect(uniqueDbFieldName("name", [])).toBe("name");
    expect(uniqueDbFieldName("name", ["role", "bio"])).toBe("name");
  });

  it("appends a numeric suffix on collision (case-insensitive)", () => {
    expect(uniqueDbFieldName("name", ["name"])).toBe("name_1");
    expect(uniqueDbFieldName("name", ["name", "name_1"])).toBe("name_2");
    expect(uniqueDbFieldName("Name", ["name"])).toBe("name_1");
  });

  it("falls back to field when the base is empty", () => {
    expect(uniqueDbFieldName("", [])).toBe("field");
    expect(uniqueDbFieldName("   ", ["field"])).toBe("field_1");
  });
});

describe("widgetConfigKeys", () => {
  it("adds the common field settings to a widget that declares only its own options", () => {
    const keys = widgetConfigKeys(["folderId", "enableDropzone"]);
    for (const key of ["label", "db_fieldName", "required", "translated", "icon", "helper"]) {
      expect(keys).toContain(key);
    }
    expect(keys).toContain("folderId");
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps widget-specific keys and does not duplicate shared ones", () => {
    const keys = widgetConfigKeys(["label", "minLength", "placeholder"]);
    expect(keys.filter((k) => k === "label")).toHaveLength(1);
    expect(keys.filter((k) => k === "placeholder")).toHaveLength(1);
    expect(keys).toContain("minLength");
  });
});

describe("normalizeWidgetFlags", () => {
  it("turns missing required/translated flags into explicit false", () => {
    const out = normalizeWidgetFlags({ label: "Photo", db_fieldName: "photo", widget: {} });
    expect(out.required).toBe(false);
    expect(out.translated).toBe(false);
    // the original field object is not mutated
    expect(out.label).toBe("Photo");
  });

  it("keeps explicit true flags and preserves other field props", () => {
    const out = normalizeWidgetFlags({
      label: "Name",
      required: true,
      translated: true,
      icon: "user",
    });
    expect(out.required).toBe(true);
    expect(out.translated).toBe(true);
    expect(out.icon).toBe("user");
  });
});

describe("validateRelationTargets", () => {
  it("accepts fields with no relation or valid case-insensitive targets", () => {
    expect(
      validateRelationTargets(
        [
          { db_fieldName: "title", widget: "input" },
          { db_fieldName: "author", relation: "Authors" },
          { db_fieldName: "parent", relation: "posts" },
        ],
        ["authors", "Posts"],
      ),
    ).toEqual({ ok: true });
  });

  it("rejects dangling relation targets with deduplicated target names", () => {
    const res = validateRelationTargets(
      [
        { db_fieldName: "author", relation: "MissingA" },
        { db_fieldName: "coauthor", relation: "MissingA" },
        { db_fieldName: "tag", relation: "MissingB" },
      ],
      ["Posts"],
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.invalidTargets).toEqual(["MissingA", "MissingB"]);
      expect(res.message).toContain("MissingA, MissingB");
    }
  });
});
