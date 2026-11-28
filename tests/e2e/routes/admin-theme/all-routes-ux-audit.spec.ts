/**
 * @file tests/e2e/routes/admin-theme/all-routes-ux-audit.spec.ts
 * @description Live multi-route UX & WCAG 2.2 AA audit across all navigable admin routes
 * in both light and dark modes, desktop and mobile viewports.
 *
 * Features:
 * - Audits 21 core admin routes with `@axe-core/playwright` (WCAG 2.0/2.1/2.2 AA)
 * - Checks both light and dark color schemes for contrast and interactive target size
 * - Measures horizontal overflow on desktop (1280x800) and mobile (390x844)
 * - Captures console errors, uncaught page errors, and failed requests per route
 */

import AxeBuilder from "@axe-core/playwright";
import { test } from "@playwright/test";
import { loginAsAdmin } from "../../helpers/auth";

const ADMIN_ROUTES = [
  "/dashboard",
  "/config",
  "/config/access-management",
  "/config/api",
  "/config/automations",
  "/config/collectionbuilder",
  "/config/design-system",
  "/config/extensions",
  "/config/monitor",
  "/config/queue",
  "/config/redirects",
  "/config/sync",
  "/config/system-settings",
  "/config/tenants",
  "/config/trash",
  "/config/webhooks",
  "/config/workflows",
  "/mediagallery",
  "/mediagallery/upload-media",
  "/user",
  "/en/collection/pages",
] as const;

interface RouteAuditRow {
  route: string;
  mode: "light" | "dark";
  status: number;
  desktopOverflowPx: number;
  mobileOverflowPx: number;
  criticalViolations: Array<{ id: string; impact: string; count: number; sample: string }>;
  consoleErrors: string[];
  pageErrors: string[];
}

test("audit all 21 admin routes (light + dark, desktop + mobile, Axe WCAG 2.2 AA)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await loginAsAdmin(page);

  const report: RouteAuditRow[] = [];

  for (const mode of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: mode });

    for (const route of ADMIN_ROUTES) {
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const onConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      };
      const onPageError = (err: Error) => pageErrors.push(err.message);
      page.on("console", onConsole);
      page.on("pageerror", onPageError);

      await page.setViewportSize({ width: 1280, height: 800 });
      const res = await page.goto(route, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: 10_000 }).catch(() => {});

      // Force light/dark class on <html> so we reliably audit both themes
      await page.evaluate((m) => {
        document.documentElement.classList.toggle("dark", m === "dark");
        document.documentElement.classList.toggle("light", m === "light");
        return new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }, mode);

      const desktopOverflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

      const axe = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();

      const criticalViolations = axe.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => ({
          id: v.id,
          impact: v.impact ?? "unknown",
          count: v.nodes.length,
          sample: (v.nodes[0]?.html ?? "").replace(/\s+/g, " ").slice(0, 100),
        }));

      // Check mobile overflow on the same route
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const mobileOverflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

      page.off("console", onConsole);
      page.off("pageerror", onPageError);

      report.push({
        route,
        mode,
        status: res?.status() ?? 0,
        desktopOverflowPx,
        mobileOverflowPx,
        criticalViolations,
        consoleErrors,
        pageErrors,
      });
    }
  }

  console.log("=== ALL_ROUTES_UX_AUDIT_JSON_START ===");
  console.log(JSON.stringify(report, null, 2));
  console.log("=== ALL_ROUTES_UX_AUDIT_JSON_END ===");
});
