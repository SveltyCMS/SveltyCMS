/**
 * @file tests/unit/test-harness/negative-mock-guard-isolated.test.ts
 * @description Isolated subprocess target — must NOT be listed in REAL_DB_TEST_MARKERS.
 *
 * Runs with `BUN_TEST_MOCKS=true` so `@src/databases/db` resolves to `mockDbAdapter`;
 * `assertRealAdapter` must then reject it with the real adapter's `type` field message.
 *
 * Features:
 * - Rejects the mock adapter via the real `assertRealAdapter` contract message
 */
import { describe, expect, it } from "vitest";
import { getDb } from "@src/databases/db";
import { assertRealAdapter } from "@tests/helpers/assert-real-adapter";

describe("isolated mock detection", () => {
  it("rejects mockDbAdapter", () => {
    expect(() => assertRealAdapter(getDb())).toThrow(/Expected a real adapter with a `type` field/);
  });
});
