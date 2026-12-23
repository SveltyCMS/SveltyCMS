/**
 * @file tests/unit/routes/dashboard-role-access.test.ts
 * @description Dashboard-access vocabulary for the seeded roles: both catalog
 * ids (`system:dashboard` and `dashboard:read`) open the dashboard, and role
 * rows with missing data fail closed.
 *
 * The route-level load assertions live in `dashboard-page-server.test.ts`;
 * this file pins the pure guard helpers so a regression in
 * `rolesGrantDashboardAccess` fails independently of the page loader.
 *
 * Features:
 * - Both catalog ids are recognized as the dashboard grant
 * - Role-row lookup tolerates missing/empty permission data
 */

import { describe, expect, it } from "vitest";
import {
  DASHBOARD_ACCESS_PERMISSION_IDS,
  isDashboardAccessPermission,
  rolesGrantDashboardAccess,
} from "@src/databases/auth/dashboard-access";

describe("dashboard-access vocabulary", () => {
  it("treats both catalog ids as the dashboard grant", () => {
    expect(DASHBOARD_ACCESS_PERMISSION_IDS).toEqual(["dashboard:read", "system:dashboard"]);
    for (const id of DASHBOARD_ACCESS_PERMISSION_IDS) {
      expect(isDashboardAccessPermission(id), id).toBe(true);
    }
    expect(isDashboardAccessPermission("collections:read")).toBe(false);
  });

  it("finds the grant in any role and tolerates missing role data", () => {
    expect(rolesGrantDashboardAccess([{ permissions: ["system:dashboard"] }])).toBe(true);
    expect(
      rolesGrantDashboardAccess([{ permissions: ["collections:read"] }, { permissions: null }]),
    ).toBe(false);
    expect(rolesGrantDashboardAccess(undefined)).toBe(false);
    expect(rolesGrantDashboardAccess([])).toBe(false);
  });
});
