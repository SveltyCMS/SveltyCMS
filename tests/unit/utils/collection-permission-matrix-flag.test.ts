/**
 * @file tests/unit/utils/collection-permission-matrix-flag.test.ts
 * @description
 * Pins the Collection Builder role matrix shut until a server path enforces the
 * shape it writes. The matrix persists `collection.permissions[roleName] =
 * { view, edit, write }`, but core authorization reads the role permission set and
 * `can()` - so an operator who revoked access in the builder still saw the API
 * serve the request. Shipping the control would advertise enforcement that does
 * not exist; the flag below keeps it out of the GUI until that changes.
 *
 * ### Features:
 * - flag is off
 * - the matrix block is gated by the flag
 * - the disabled state sends operators to Access Management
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
  it("ships disabled", () => {
    expect(COLLECTION_PERMISSION_MATRIX_ENABLED).toBe(false);
  });

  it("names the value it would write, so the reason survives edits", () => {
    const flags = readFileSync(resolve(process.cwd(), "src/utils/feature-flags.ts"), "utf8");
    expect(flags).toContain("collection.permissions");
    expect(flags).toContain("COLLECTION_PERMISSION_MATRIX_ENABLED = false");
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
