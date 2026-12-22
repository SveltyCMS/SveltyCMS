/**
 * @file tests/unit/databases/json-data-patch-merge.test.ts
 * @description Unit guard for the partial-update JSON `data` merge helpers.
 *
 * Features:
 * - `jsonPatchNeedsJsMerge` / `canMergeJsonPatchInOneStatement` — pins the exactness
 *   boundary: `json_patch` / `JSON_MERGE_PATCH` (RFC 7396) merge nested objects
 *   recursively and delete keys patched with `null`, so exactly those values must
 *   take the JS merge path. Scalars, dates and arrays are replaced identically by
 *   both, so they stay on the zero-read SQL operator path.
 * - `jsonMergeWrapperExpression` — the PostgreSQL `jsonb || jsonb` wrapper text.
 * - `mergeJsonPatchShallow` — overwrites keys and keeps explicit nulls, without
 *   mutating the stored blob or copying inherited patch keys.
 * - `parseJsonDataBlob` — TEXT vs pre-decoded object vs double-encoded payloads,
 *   with NULL/malformed/non-object input returning null so a merge fails closed.
 * - marker lifecycle — the patch marker is invisible to `Object.keys`, spreads
 *   and JSON serialization (so no SQL builder ever sees an extra column) and is
 *   dropped once the caller has produced a complete blob.
 */

import { describe, it, expect } from "vitest";
import {
  canMergeJsonPatchInOneStatement,
  jsonMergeWrapperExpression,
  mergeJsonPatchShallow,
} from "@src/databases/core/sql-json-patch";
import {
  clearJsonDataPatch,
  getJsonDataPatch,
  jsonPatchNeedsJsMerge,
  parseJsonDataBlob,
  setJsonDataPatch,
} from "@src/databases/core/query-primitives";

describe("jsonMergeWrapperExpression", () => {
  it("wraps the column in the exact jsonb shallow-merge operator", () => {
    expect(jsonMergeWrapperExpression(`"data"`)).toEqual({
      prefix: `COALESCE("data", '{}'::jsonb) || `,
      suffix: `::jsonb`,
    });
  });
});

describe("RFC 7396 deviation boundary — jsonPatchNeedsJsMerge & one-statement merge", () => {
  const cases: Array<{ name: string; patch: Record<string, unknown>; needsJs: boolean }> = [
    { name: "empty patch", patch: {}, needsJs: false },
    {
      name: "scalars",
      patch: { title: "x", views: 3, published: true },
      needsJs: false,
    },
    { name: "array", patch: { tags: ["a", "b"] }, needsJs: false },
    { name: "empty array", patch: { tags: [] }, needsJs: false },
    {
      name: "Date",
      patch: { when: new Date("2026-09-22T00:00:00.000Z") },
      needsJs: false,
    },
    { name: "Uint8Array", patch: { blob: new Uint8Array([1, 2]) }, needsJs: false },
    { name: "nested object", patch: { seo: { title: "a" } }, needsJs: true },
    { name: "mixed scalar + nested", patch: { title: "x", seo: { title: "a" } }, needsJs: true },
    { name: "explicit null", patch: { relation: null }, needsJs: true },
    { name: "mixed array + null", patch: { tags: ["a"], relation: null }, needsJs: true },
  ];

  it("keeps only scalar/date/array patches on the SQL path and routes nested objects and nulls to JS", () => {
    for (const { name, patch, needsJs } of cases) {
      expect(jsonPatchNeedsJsMerge(patch), name).toBe(needsJs);
      // "subset" dialects (json_patch / JSON_MERGE_PATCH) follow the same boundary;
      // "operator" dialects (PostgreSQL jsonb ||) merge every patch in SQL.
      expect(canMergeJsonPatchInOneStatement("subset", patch), `${name} subset`).toBe(!needsJs);
      expect(canMergeJsonPatchInOneStatement("operator", patch), `${name} operator`).toBe(true);
    }
  });

  it("ignores inherited properties", () => {
    const patch = Object.create({ inherited: { nested: true } }) as Record<string, unknown>;
    patch.views = 1;
    expect(jsonPatchNeedsJsMerge(patch)).toBe(false);
  });
});

describe("mergeJsonPatchShallow", () => {
  it("overwrites patched keys and keeps unmentioned stored keys", () => {
    expect(
      mergeJsonPatchShallow({ title: "old", views: 1, tags: ["a"] }, { title: "new", views: 2 }),
    ).toEqual({ title: "new", views: 2, tags: ["a"] });
  });

  it("keeps explicit nulls instead of deleting the key", () => {
    expect(mergeJsonPatchShallow({ relation: { id: "1" } }, { relation: null })).toEqual({
      relation: null,
    });
  });

  it("does not mutate the stored blob and ignores inherited patch keys", () => {
    const stored = { title: "old" };
    const patch = Object.create({ inherited: true }) as Record<string, unknown>;
    patch.title = "new";

    const merged = mergeJsonPatchShallow(stored, patch);

    expect(merged).toEqual({ title: "new" });
    expect(stored).toEqual({ title: "old" });
    expect(Object.hasOwn(merged, "inherited")).toBe(false);
  });
});

describe("parseJsonDataBlob — stored blob decoding", () => {
  it("parses SQLite-style JSON text", () => {
    expect(parseJsonDataBlob('{"title":"x","views":3}')).toEqual({ title: "x", views: 3 });
  });

  it("accepts an already-decoded object (MariaDB JSON columns)", () => {
    const obj = { title: "x" };
    expect(parseJsonDataBlob(obj)).toBe(obj);
  });

  it("unwraps a double-encoded payload", () => {
    expect(parseJsonDataBlob(JSON.stringify('{"title":"x"}'))).toEqual({ title: "x" });
  });

  it("fails closed on NULL, empty, malformed and non-object payloads", () => {
    expect(parseJsonDataBlob(null)).toBeNull();
    expect(parseJsonDataBlob(undefined)).toBeNull();
    expect(parseJsonDataBlob("")).toBeNull();
    expect(parseJsonDataBlob("{not json")).toBeNull();
    expect(parseJsonDataBlob("[1,2,3]")).toBeNull();
    expect(parseJsonDataBlob("42")).toBeNull();
    expect(parseJsonDataBlob('"scalar"')).toBeNull();
  });
});

describe("JSON patch marker lifecycle", () => {
  it("is invisible to column enumeration and serialization", () => {
    const values: Record<string, unknown> = { title: "x", updatedAt: "2026-09-22T00:00:00.000Z" };
    setJsonDataPatch(values, { title: "x" });

    expect(Object.keys(values)).toEqual(["title", "updatedAt"]);
    expect(JSON.stringify(values)).toBe('{"title":"x","updatedAt":"2026-09-22T00:00:00.000Z"}');
    expect(getJsonDataPatch({ ...values, other: 1 })).toBeUndefined();
    expect(getJsonDataPatch(values)).toEqual({ title: "x" });

    clearJsonDataPatch(values);
    expect(getJsonDataPatch(values)).toBeUndefined();
  });
});
