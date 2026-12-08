/**
 * @file tests/unit/api/endpoint-permissions-parity.test.ts
 * @description Verifies that every routable API namespace in `_API_NAMESPACE_KEYS`
 * has an entry in `ENDPOINT_PERMISSIONS`, or is explicitly documented as
 * intentionally unmapped (public, setup-gated, or test-bypass).
 */

import { describe, expect, it } from "vitest";
import { _API_NAMESPACE_KEYS } from "@src/routes/api/[...path]/+server";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";

const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, "");

/** Intentionally unmapped in ENDPOINT_PERMISSIONS (fail-closed / public / setup / test-bypass). */
const INTENTIONALLY_UNMAPPED = new Set([
  "auth",
  "user",
  "scim",
  "setup",
  "health",
  "gettokensprovided",
  "reset",
  "seed",
  "reinitialize",
]);

describe("ENDPOINT_PERMISSIONS parity with _API_NAMESPACE_KEYS", () => {
  it("maps every non-exempt routable namespace in NAMESPACE_CONFIG", () => {
    const mapped = new Set(Object.keys(ENDPOINT_PERMISSIONS).map(norm));
    const missing = _API_NAMESPACE_KEYS.filter((k) => {
      const n = norm(k);
      return !mapped.has(n) && !INTENTIONALLY_UNMAPPED.has(n);
    });
    expect(missing).toEqual([]);
  });
});
