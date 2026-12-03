/**
 * @file tests/e2e/routes/admin-theme/rtl-usability.spec.ts
 * @description Verifies RTL (`dir="rtl"`) layout integrity, zero horizontal overflow,
 * and mirrored sidebar geometry across core admin routes on desktop and mobile viewports.
 */

import { expect, test } from "../../fixtures/base";
import { loginAsAdmin } from "../../helpers/auth";

const RTL_ROUTES = ["/dashboard", "/inbox", "/config", "/config/audit-logs", "/config/workflows"];

test.describe("Admin RTL usability & responsiveness", () => {
  test.setTimeout(120_000);

  test("renders core admin routes overflow-free in RTL on desktop and mobile", async ({ page }) => {
    await loginAsAdmin(page);

    for (const route of RTL_ROUTES) {
      await page.setViewportSize({ width: 1280, height: 800 });
      const res = await page.goto(route, { waitUntil: "domcontentloaded", timeout: 25_000 });
      expect(res?.status() ?? 200, `HTTP status on RTL ${route}`).toBeLessThan(400);

      await page.evaluate(() => {
        document.documentElement.setAttribute("dir", "rtl");
      });

      const desktopOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(desktopOverflow, `RTL desktop overflow on ${route}`).toBeLessThanOrEqual(2);

      // Verify left sidebar mirrors to inline-start (right edge) in RTL on desktop.
      const sidebarBox = await page
        .locator("aside")
        .first()
        .boundingBox()
        .catch(() => null);
      if (sidebarBox && sidebarBox.width > 0) {
        expect(sidebarBox.x, `Sidebar should anchor at right in RTL on ${route}`).toBeGreaterThan(
          400,
        );
      }

      // Verify mobile (<768px) stays overflow-free in RTL.
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(mobileOverflow, `RTL mobile overflow on ${route}`).toBeLessThanOrEqual(2);
    }
  });
});
