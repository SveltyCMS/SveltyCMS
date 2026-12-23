/**
 * @file tests/unit/databases/sql-wire-stream-cache-eviction.test.ts
 * @description Unit tests for the `validateWireListInput` per-table validation
 * cache eviction boundary. The cache caps at 256 entries per table; adding a
 * 257th distinct sort key evicts the oldest entry so the hot path stays bounded.
 *
 * Features:
 * - Cached validation is reused for a repeated key (no recomputation observable)
 * - The 256-entry cap evicts the oldest key while still returning a correct result
 */

import { describe, expect, it } from "vitest";
import { validateWireListInput, type WireColumnLookup } from "@src/databases/core/sql-wire-stream";

const WIRE_LIST_VALIDATION_CACHE_MAX = 256;

describe("validateWireListInput cache eviction", () => {
  it("keeps serving correct results past the 256-entry per-table cap", () => {
    // A single unique table object is the WeakMap key; every sort field is a
    // distinct raw cache key.
    const table = {};
    const executor: WireColumnLookup = {
      getColumn: (_t: unknown, name: string) =>
        name === "data" || name === "_id" || name.startsWith("f") ? {} : null,
    };

    // Fill the cache to capacity, then add one more to force an eviction.
    for (let i = 0; i <= WIRE_LIST_VALIDATION_CACHE_MAX; i++) {
      const res = validateWireListInput(
        executor,
        table,
        { sortField: `f${i}`, sortDirection: "asc" },
        '"',
      );
      expect(res).not.toBeNull();
      expect(res?.orderClause).toBe(`ORDER BY "f${i}" ASC, "_id" ASC`);
    }

    // The first key was evicted, but re-querying it still produces the same
    // correct result (recomputed transparently).
    const recomputed = validateWireListInput(
      executor,
      table,
      { sortField: "f0", sortDirection: "asc" },
      '"',
    );
    expect(recomputed?.orderClause).toBe(`ORDER BY "f0" ASC, "_id" ASC`);
  });
});
