/**
 * @file tests/unit/routes/collectionbuilder-dirty.test.ts
 * @description Unit tests for the Collection Builder's baseline structural diff.
 *
 * The leave guard must ignore volatile metadata and server bookkeeping while
 * still detecting every change the Save action would persist: identity, order,
 * nesting, names and category/collection shape.
 */

import { describe, expect, it } from "vitest";
import {
  isStructureDirty,
  type StructureNodeSnapshot,
} from "@src/routes/(app)/config/collectionbuilder/collectionbuilder-dirty";

/** Test fixture keeps the volatile fields the helper must ignore. */
type TestNode = StructureNodeSnapshot & {
  updatedAt?: string;
  createdAt?: string;
  _rev?: string;
};

const node = (overrides: Partial<TestNode> = {}): TestNode => ({
  _id: "node-1",
  parentId: null,
  name: "Posts",
  path: "/posts",
  source: "filesystem",
  nodeType: "collection",
  order: 0,
  icon: "mdi:post",
  description: "Blog posts",
  translations: [{ languageTag: "en", translationName: "Posts", isDefault: true }],
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2025-12-01T00:00:00.000Z",
  ...overrides,
});

describe("isStructureDirty", () => {
  it("returns false for identical structures built from separate objects", () => {
    const baseline = [node(), node({ _id: "node-2", name: "Pages", order: 1 })];
    const current = [node(), node({ _id: "node-2", name: "Pages", order: 1 })];

    expect(isStructureDirty(baseline, current)).toBe(false);
  });

  it("returns false for the same structure compared with itself", () => {
    const structure = [node(), node({ _id: "node-2", order: 1 })];

    expect(isStructureDirty(structure, structure)).toBe(false);
  });

  it("detects reordered flat nodes even when order/parent are unchanged", () => {
    const baseline = [node(), node({ _id: "node-2", name: "Pages", order: 1 })];
    const current = [node({ _id: "node-2", name: "Pages", order: 1 }), node()];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects a changed order field", () => {
    const baseline = [node(), node({ _id: "node-2", name: "Pages", order: 1 })];
    const current = [node(), node({ _id: "node-2", name: "Pages", order: 3 })];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects a renamed node", () => {
    const baseline = [node()];
    const current = [node({ name: "Articles" })];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects a renamed translation", () => {
    const baseline = [node()];
    const current = [
      node({
        translations: [{ languageTag: "en", translationName: "Articles", isDefault: true }],
      }),
    ];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects a re-nested node (parentId change)", () => {
    const baseline = [node({ _id: "cat-1", nodeType: "category" }), node()];
    const current = [node({ _id: "cat-1", nodeType: "category" }), node({ parentId: "cat-1" })];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects re-ordered children in a nested tree", () => {
    const baseline = [
      node({
        _id: "cat-1",
        nodeType: "category",
        children: [
          node({ _id: "child-1", parentId: "cat-1" }),
          node({ _id: "child-2", parentId: "cat-1", order: 1 }),
        ],
      }),
    ];
    const current = [
      node({
        _id: "cat-1",
        nodeType: "category",
        children: [
          node({ _id: "child-2", parentId: "cat-1", order: 1 }),
          node({ _id: "child-1", parentId: "cat-1" }),
        ],
      }),
    ];

    expect(isStructureDirty(baseline, current)).toBe(true);
  });

  it("detects an added or removed node", () => {
    const baseline = [node(), node({ _id: "node-2", order: 1 })];

    expect(isStructureDirty(baseline, [node()])).toBe(true);
    expect(isStructureDirty([node()], baseline)).toBe(true);
  });

  it("detects a changed category/collection shape (icon, description, collectionDef)", () => {
    expect(isStructureDirty([node()], [node({ icon: "mdi:newspaper" })])).toBe(true);
    expect(isStructureDirty([node()], [node({ description: "" })])).toBe(true);
    expect(
      isStructureDirty(
        [node({ collectionDef: { name: "posts", path: "/posts" } })],
        [node({ collectionDef: { name: "articles", path: "/posts" } })],
      ),
    ).toBe(true);
  });

  it("ignores volatile timestamps and revision bookkeeping", () => {
    const baseline = [node({ _rev: "1" })];
    const current = [
      node({
        updatedAt: "2026-06-01T12:00:00.000Z",
        createdAt: "2026-06-01T12:00:00.000Z",
        _rev: "9",
      }),
    ];

    expect(isStructureDirty(baseline, current)).toBe(false);
  });

  it("ignores function-valued schema hooks and transient UI keys", () => {
    const hook = () => undefined;
    const baseline = [node({ collectionDef: { name: "posts", hooks: { beforeValidate: hook } } })];
    const current = [
      node({
        collectionDef: {
          name: "posts",
          hooks: { beforeValidate: () => undefined },
          __fieldIndex: 3,
        },
      }),
    ];

    expect(isStructureDirty(baseline, current)).toBe(false);
  });

  it("returns false for an empty or undefined baseline (do not prompt before load)", () => {
    expect(isStructureDirty([], [node()])).toBe(false);
    expect(isStructureDirty(null, [node()])).toBe(false);
    expect(isStructureDirty(undefined, [node()])).toBe(false);
    expect(isStructureDirty(undefined, undefined)).toBe(false);
  });

  it("treats a missing current draft with a non-empty baseline as dirty", () => {
    expect(isStructureDirty([node()], null)).toBe(true);
    expect(isStructureDirty([node()], undefined)).toBe(true);
  });
});
