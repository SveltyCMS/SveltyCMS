/**
 * @file tests/unit/test-harness/centralized-mock.test.ts
 * @description Demonstrates the centralized mock registry pattern.
 *
 * Instead of ad-hoc `vi.mock()` calls that silently drift when the real API changes,
 * use the type-checked mock registry. This file pins `createMockDbAdapter` to the
 * real `IDBAdapter` surface at compile time and exercises its override semantics.
 *
 * Features:
 * - Compile-time structural assignment of the mock's data-access namespaces to IDBAdapter
 * - Runtime checks for the five top-level namespaces (`crud`, `auth`, `collection`, `media`, `system`)
 * - Table-driven override scenarios asserting overrides apply and other namespaces survive
 * - Contract test pinning the shallow (namespace-replacing) override merge semantics
 */
import { describe, it, expect } from "vitest";
import { createMockDbAdapter } from "../mocks/registry";
import type { IDBAdapter } from "@src/databases/db-interface";

type MockDb = ReturnType<typeof createMockDbAdapter>;

/**
 * Compile-time structural anchor. `createMockDbAdapter` types its sub-namespaces as
 * `any` (the registry is a partial mock, not a full adapter), so the compiler cannot
 * verify each method here; this assignment instead pins the five data-access namespace
 * *names* to the real `IDBAdapter` interface. Rename or remove one and this file fails
 * to compile. The per-method coverage is asserted at runtime below.
 */
const _compileTimeSurface: Pick<IDBAdapter, "auth" | "crud" | "collection" | "media" | "system"> =
  createMockDbAdapter();
void _compileTimeSurface;

type AsyncFn = () => Promise<unknown>;

interface OverrideScenario {
  readonly label: string;
  readonly patch: Record<string, unknown>;
  readonly overridden: (db: MockDb) => AsyncFn;
  readonly expected: unknown;
  readonly preserved: (db: MockDb) => AsyncFn;
}

const OVERRIDE_SCENARIOS: readonly OverrideScenario[] = [
  {
    label: "crud.findOne",
    patch: { crud: { findOne: () => Promise.resolve({ success: true, data: { _id: "custom" } }) } },
    overridden: (db) => db.crud.findOne,
    expected: { success: true, data: { _id: "custom" } },
    preserved: (db) => db.auth.getUserById,
  },
  {
    label: "auth.getUserById",
    patch: { auth: { getUserById: () => Promise.resolve({ success: true, data: { _id: "a" } }) } },
    overridden: (db) => db.auth.getUserById,
    expected: { success: true, data: { _id: "a" } },
    preserved: (db) => db.media.files.getByHash,
  },
  {
    label: "collection.getModel",
    patch: { collection: { getModel: () => Promise.resolve({ _id: "c", name: "c", fields: [] }) } },
    overridden: (db) => db.collection.getModel,
    expected: { _id: "c", name: "c", fields: [] },
    preserved: (db) => db.system.preferences.get,
  },
  {
    label: "media.files.getByHash",
    patch: {
      media: { files: { getByHash: () => Promise.resolve({ success: true, data: { _id: "m" } }) } },
    },
    overridden: (db) => db.media.files.getByHash,
    expected: { success: true, data: { _id: "m" } },
    preserved: (db) => db.crud.findOne,
  },
];

describe("Centralized Mock Registry Pattern", () => {
  it("exposes the five data-access namespaces", () => {
    const db = createMockDbAdapter();
    expect(typeof db.crud).toBe("object");
    expect(typeof db.auth).toBe("object");
    expect(typeof db.collection).toBe("object");
    expect(typeof db.media).toBe("object");
    expect(typeof db.system).toBe("object");
  });

  it("provides the required methods on each namespace", () => {
    const db = createMockDbAdapter();
    expect(db.crud.findOne).toBeDefined();
    expect(db.crud.insert).toBeDefined();
    expect(db.crud.findMany).toBeDefined();
    expect(db.auth.getUserById).toBeDefined();
    expect(db.auth.validateSession).toBeDefined();
    expect(db.collection.getModel).toBeDefined();
    expect(db.media.files.getByHash).toBeDefined();
    expect(db.system.preferences.get).toBeDefined();
  });

  it.each(OVERRIDE_SCENARIOS)(
    "override applies for $label while other namespaces stay functional",
    async ({ patch, overridden, expected, preserved }) => {
      const custom = createMockDbAdapter(patch);

      const overriddenFn = overridden(custom);
      expect(typeof overriddenFn).toBe("function");
      await expect(overriddenFn()).resolves.toEqual(expected);

      const preservedFn = preserved(custom);
      expect(typeof preservedFn).toBe("function");
      expect(preservedFn()).toBeInstanceOf(Promise);
    },
  );

  it("merges overrides shallowly: a namespace override replaces the whole namespace", () => {
    const custom = createMockDbAdapter({
      crud: { findOne: () => Promise.resolve({ success: true, data: { _id: "custom" } }) },
    });

    // The overridden key applies…
    expect(typeof custom.crud.findOne).toBe("function");
    // …but sibling methods in the same namespace are NOT deep-merged back in.
    expect(custom.crud.insert).toBeUndefined();
    // Non-overridden namespaces are left fully intact.
    expect(typeof custom.auth.getUserById).toBe("function");
    expect(typeof custom.media.files.getByHash).toBe("function");
  });
});
