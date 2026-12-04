/**
 * @file tests/e2e/routes/admin-theme/rtl-usability.spec.ts
 * @description Verifies end-to-end RTL (`systemLanguage=ar` -> `dir="rtl"`) layout integrity,
 * zero horizontal overflow, mirrored sidebar geometry, and RTL dropdown positioning across
 * core admin routes on desktop and mobile viewports.
 *
 * Features:
 * - Drives real SSR + hydration RTL via the `systemLanguage=ar` cookie
 * - Asserts `html[dir="rtl"]` persists after hydration across 5 core admin routes
 * - Asserts zero horizontal overflow on desktop (1280x800) and mobile (390x844)
 * - Asserts desktop sidebar anchors to inline-start (right edge)
 * - Asserts left-sidebar language dropdown opens inside viewport in RTL (`left-start`)
 */

import { expect, test } from "../../fixtures/base";
import { loginAsAdmin } from "../../helpers/auth";

const RTL_ROUTES = ["/dashboard", "/inbox", "/config", "/config/audit-logs", "/config/workflows"];

test.describe("Admin RTL usability & responsiveness", () => {
  test.setTimeout(120_000);

  test("renders core admin routes overflow-free in RTL on desktop and mobile", async ({ page }) => {
    await loginAsAdmin(page);

    const origin = new URL(page.url()).origin;
    await page.context().addCookies([
      {
        name: "systemLanguage",
        value: "ar",
        url: origin,
        sameSite: "Lax",
      },
    ]);

    try {
      for (const route of RTL_ROUTES) {
        await page.setViewportSize({ width: 1280, height: 800 });
        const res = await page.goto(route, { waitUntil: "domcontentloaded", timeout: 25_000 });
        expect(res?.status() ?? 200, `HTTP status on RTL ${route}`).toBeLessThan(400);

        await page
          .waitForSelector('html[data-hydrated="true"]', { timeout: 10_000 })
          .catch(() => undefined);

        // Verify SSR + hydration preserved RTL direction for Arabic systemLanguage
        await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

        const desktopOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(desktopOverflow, `RTL desktop overflow on ${route}`).toBeLessThanOrEqual(2);

        // Verify left sidebar mirrors to inline-start (right edge) in RTL on desktop.
        const sidebarBox = await page
          .getByTestId("app-left-sidebar")
          .boundingBox()
          .catch(() => null);
        expect(sidebarBox, `Sidebar visible on RTL ${route}`).not.toBeNull();
        if (sidebarBox && sidebarBox.width > 0) {
          expect(sidebarBox.x, `Sidebar should anchor at right in RTL on ${route}`).toBeGreaterThan(
            800,
          );
        }

        // On /dashboard, verify the language dropdown mirrors inward (left-start) in RTL
        if (route === "/dashboard") {
          const langTrigger = page.getByTestId("language-selector-trigger");
          await expect(langTrigger).toBeVisible({ timeout: 10_000 });
          const triggerBox = await langTrigger.boundingBox();
          await langTrigger.click();

          const menu = page
            .locator('[role="dialog"], [role="menu"], [data-popover-content]')
            .first();
          const menuVisible = await menu.isVisible({ timeout: 3_000 }).catch(() => false);
          if (menuVisible && triggerBox) {
            const menuBox = await menu.boundingBox();
            if (menuBox) {
              expect(
                menuBox.x,
                "RTL dropdown must stay inside left viewport edge",
              ).toBeGreaterThanOrEqual(0);
              expect(
                menuBox.x + menuBox.width,
                "RTL dropdown must stay inside right viewport edge",
              ).toBeLessThanOrEqual(1282);
            }
          }
          await page.keyboard.press("Escape").catch(() => undefined);
        }

        // Verify mobile (<768px) stays overflow-free in RTL.
        await page.setViewportSize({ width: 390, height: 844 });
        const mobileOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(mobileOverflow, `RTL mobile overflow on ${route}`).toBeLessThanOrEqual(2);
      }
    } finally {
      await page.context().addCookies([
        {
          name: "systemLanguage",
          value: "en",
          url: origin,
          sameSite: "Lax",
        },
      ]);
    }
  });
});
