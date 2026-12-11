/**
 * @file tests/unit/routes/dashboard-widget-registry.test.ts
 * @description Pins that the compile-time dashboard widget registry actually
 * discovers the built-in widget packages and that the picker list is non-empty.
 */

import { describe, expect, it } from "vitest";
import { getInstalledDashboardWidgets } from "@src/services/core/dashboard-manifest-registry";
import { manifestsToPickerList } from "../../../src/routes/(app)/dashboard/widget-runtime";

describe("dashboard widget registry", () => {
  it("discovers built-in widget packages", () => {
    const widgets = getInstalledDashboardWidgets();
    expect(widgets.length).toBeGreaterThan(0);
    expect(widgets.map((w) => w.id)).toContain("cpu");
  });

  it("builds a non-empty picker list", () => {
    const picker = manifestsToPickerList(getInstalledDashboardWidgets());
    expect(picker.length).toBeGreaterThan(0);
  });
});
