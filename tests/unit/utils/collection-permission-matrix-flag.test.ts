/**
 * @file tests/unit/utils/collection-permission-matrix-flag.test.ts
 * @description
 * Pins the Collection Builder role matrix open only while a server path enforces
 * the shape it writes. The matrix persists `collection.permissions[roleName] =
 * { view, edit, write }`; the SDK/API authorization layer reads that exact shape
 * through `collection-permission-matrix.ts` (restrictive on top of RBAC), so the
 * flag below may ship enabled.
 *
 * ### Features:
 * - flag is on
 * - the flags source names the server reader that makes the control truthful
 * - the matrix block is gated by the flag
 * - the disabled fallback still sends operators to Access Management
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { COLLECTION_PERMISSION_MATRIX_ENABLED } from "@utils/feature-flags";

const TAB = resolve(
  process.cwd(),
  "src/routes/(app)/config/collectionbuilder/[action]/[...contentPath]/tabs/collection-permissions.svelte",
);
const tabSource = readFileSync(TAB, "utf8");

describe("collection permission matrix flag", () => {
  it("ships enabled because the server enforces the matrix", () => {
    expect(COLLECTION_PERMISSION_MATRIX_ENABLED).toBe(true);
  });

  it("names the value it writes and the server reader that enforces it", () => {
    const flags = readFileSync(resolve(process.cwd(), "src/utils/feature-flags.ts"), "utf8");
    expect(flags).toContain("collection.permissions");
    expect(flags).toContain("COLLECTION_PERMISSION_MATRIX_ENABLED = true");
    expect(flags).toContain("collection-permission-matrix");
  });

  it("gates the role matrix - not the public form toggle - behind the flag", () => {
    const guard = tabSource.indexOf("{#if COLLECTION_PERMISSION_MATRIX_ENABLED}");
    const matrix = tabSource.indexOf("<!-- Permission Matrix -->");
    expect(guard).toBeGreaterThan(-1);
    expect(matrix).toBeGreaterThan(guard);
    // The form toggle sits above the guard, so it stays reachable.
    expect(tabSource.indexOf("formEnabled")).toBeLessThan(guard);
  });

  it("points operators at Access Management while the matrix is hidden", () => {
    const branch = tabSource.slice(
      tabSource.lastIndexOf("{:else}"),
      tabSource.lastIndexOf("{/if}"),
    );
    expect(branch).toContain("/config/access-management");
    expect(branch).not.toContain("togglePermission");
  });
});
