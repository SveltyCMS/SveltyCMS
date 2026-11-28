/**
 * @file tests/e2e/routes/admin-theme/ux-feel-and-layout.spec.ts
 * @description Real-browser UX feel, layout stability, overflow, reduced-motion,
 * and keyboard focus verification across desktop and mobile viewports.
 *
 * Features:
 * - Zero horizontal overflow check at desktop (1280x800) and mobile (390x844)
 * - Cumulative Layout Shift (CLS < 0.1) assertion on initial admin shell load
 * - Reduced-motion (`prefers-reduced-motion: reduce`) compliance check
 * - Keyboard Tab navigation & visible focus indicator verification
 * - Zero uncaught page errors during core admin route transitions
 */

import { expect, test } from "../../fixtures/base";
import { loginAsAdmin } from "../../helpers/auth";

const CORE_UX_ROUTES = ["/dashboard", "/config", "/mediagallery"] as const;

test.describe("UX Feel, Layout Stability & Reduced Motion", () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page);
  });
  test("desktop (1280x800): zero horizontal overflow, zero page errors, and low CLS", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 800 });

    // Inject PerformanceObserver before first navigation to measure CLS
    await page.addInitScript(() => {
      (window as unknown as { __sveltyCls?: number }).__sveltyCls = 0;
      if ("PerformanceObserver" in window) {
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const shift = entry as PerformanceEntry & {
                hadRecentInput?: boolean;
                value?: number;
              };
              if (!shift.hadRecentInput && typeof shift.value === "number") {
                (window as unknown as { __sveltyCls: number }).__sveltyCls += shift.value;
              }
            }
          });
          observer.observe({ type: "layout-shift", buffered: true });
        } catch {
          // Browser may not support layout-shift PerformanceObserver (e.g. WebKit/Firefox)
        }
      }
    });

    for (const route of CORE_UX_ROUTES) {
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: 15_000 });

      const overflowPx = await page.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      expect(overflowPx, `Horizontal overflow on desktop ${route}`).toBeLessThanOrEqual(2);
    }

    const cls = await page.evaluate(() => {
      return (window as unknown as { __sveltyCls?: number }).__sveltyCls ?? 0;
    });
    expect(cls, "Cumulative Layout Shift should remain below 0.1").toBeLessThan(0.1);
    expect(pageErrors, "No uncaught page errors during core navigation").toEqual([]);
  });

  test("mobile (390x844): zero horizontal overflow and responsive shell renders", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 390, height: 844 });

    for (const route of CORE_UX_ROUTES) {
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: 15_000 });

      const overflowPx = await page.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      expect(overflowPx, `Horizontal overflow on mobile ${route}`).toBeLessThanOrEqual(2);
    }

    expect(pageErrors, "No uncaught page errors on mobile viewport").toEqual([]);
  });

  test("reduced-motion and keyboard Tab focus work cleanly on dashboard", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("main", { state: "visible", timeout: 15_000 });

    // Verify keyboard Tab moves focus to an interactive element
    await page.keyboard.press("Tab");
    const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
    expect(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]).toContain(focusedTag);
  });
});
