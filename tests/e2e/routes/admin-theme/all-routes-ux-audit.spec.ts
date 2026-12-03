/**
 * @file tests/e2e/routes/admin-theme/all-routes-ux-audit.spec.ts
 * @description Live multi-route UX & WCAG 2.2 AA audit across all navigable admin routes
 * in both light and dark modes, desktop and mobile viewports.
 *
 * Features:
 * - Audits 21 core admin routes with `@axe-core/playwright` (WCAG 2.0/2.1/2.2 AA)
 * - Asserts HTTP >= 200 < 400, zero horizontal overflow, zero uncaught page errors
 * - Asserts zero critical Axe findings and zero serious findings other than
 *   `color-contrast`; known serious contrast debt is ratcheted per route+mode
 * - Checks both light and dark color schemes for contrast and interactive target size
 * - Measures horizontal overflow on desktop (1280x800) and mobile (390x844)
 * - Captures console errors, uncaught page errors, and failed requests per route
 *
 * The contrast baseline is explicit, never inferred from a smaller run:
 *   UPDATE_UX_AUDIT_BASELINE=1 bun run test:e2e:quick -- <this spec>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "../../fixtures/base";
import { loginAsAdmin } from "../../helpers/auth";
import { resetAdminTheme } from "../../helpers/theme";

const ADMIN_ROUTES = [
  "/dashboard",
  "/config",
  "/config/access-management",
  "/config/api",
  "/config/audit-logs",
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
  "/inbox",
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

interface ContrastBaseline {
  version: 1;
  updatedAt: string;
  note: string;
  rows: Record<string, number>;
}

const CONTRAST_BASELINE_PATH = join(
  process.cwd(),
  "tests",
  "e2e",
  "routes",
  "admin-theme",
  "ux-audit-contrast-baseline.json",
);
const UPDATE_BASELINE = process.env.UPDATE_UX_AUDIT_BASELINE === "1";

/**
 * The 42-navigation sweep gets rate-limited by the external Iconify CDN
 * (a `429` console message); the CMS routes themselves stay 200 (asserted
 * below), so this is environment noise, not a product failure.
 */
test.use({ expectedConsoleErrors: [/status of 429/i] });

function contrastNodeCount(row: RouteAuditRow): number {
  return row.criticalViolations
    .filter((violation) => violation.id === "color-contrast")
    .reduce((count, violation) => count + violation.count, 0);
}

function readContrastBaseline(): ContrastBaseline {
  try {
    return JSON.parse(readFileSync(CONTRAST_BASELINE_PATH, "utf8")) as ContrastBaseline;
  } catch (error) {
    throw new Error(
      `Missing contrast baseline at ${CONTRAST_BASELINE_PATH}. Generate it explicitly with ` +
        `UPDATE_UX_AUDIT_BASELINE=1 bun run test:e2e:quick -- tests/e2e/routes/admin-theme/all-routes-ux-audit.spec.ts\n` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Settle hydration and finite animations before auditing. Axe composites
 * opacity, so sampling `adminFade`/theme transitions mid-flight reports phantom
 * contrast failures (the login audit documents the same failure mode).
 */
async function waitForSettledAudit(page: Page): Promise<void> {
  await page
    .waitForSelector('html[data-hydrated="true"]', { timeout: 5_000 })
    .catch(() => undefined);
  await page
    .waitForFunction(
      () =>
        document.getAnimations().every((animation) => {
          const timing = animation.effect?.getTiming();
          return timing?.iterations === Infinity || animation.playState !== "running";
        }),
      undefined,
      { timeout: 3_000 },
    )
    .catch(() => undefined);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

test("audit all 21 admin routes (light + dark, desktop + mobile, Axe WCAG 2.2 AA)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await loginAsAdmin(page);
  // Other E2E specs (and previous runs) can leave a custom admin theme active.
  // Contrast counts are only comparable against factory defaults.
  await resetAdminTheme(page);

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
      }, mode);
      await waitForSettledAudit(page);

      const desktopOverflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

      const axe = await new AxeBuilder({
        page: page as unknown as ConstructorParameters<typeof AxeBuilder>[0]["page"],
      })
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

      const row: RouteAuditRow = {
        route,
        mode,
        status: res?.status() ?? 0,
        desktopOverflowPx,
        mobileOverflowPx,
        criticalViolations,
        consoleErrors,
        pageErrors,
      };
      report.push(row);

      const label = `${mode} ${route}`;
      expect(row.status, `HTTP status on ${label}`).toBeGreaterThanOrEqual(200);
      expect(row.status, `HTTP status on ${label}`).toBeLessThan(400);
      expect(row.desktopOverflowPx, `Desktop horizontal overflow on ${label}`).toBeLessThanOrEqual(
        2,
      );
      expect(row.mobileOverflowPx, `Mobile horizontal overflow on ${label}`).toBeLessThanOrEqual(2);
      expect(row.pageErrors, `Uncaught page errors on ${label}`).toEqual([]);

      const critical = criticalViolations.filter((v) => v.impact === "critical");
      expect(critical, `Critical Axe findings on ${label}`).toEqual([]);

      // color-contrast debt is ratcheted below; everything else must be clean.
      const seriousNonContrast = criticalViolations.filter(
        (v) => v.impact === "serious" && v.id !== "color-contrast",
      );
      expect(seriousNonContrast, `Serious non-contrast Axe findings on ${label}`).toEqual([]);
    }
  }

  console.log("=== ALL_ROUTES_UX_AUDIT_JSON_START ===");
  console.log(JSON.stringify(report, null, 2));
  console.log("=== ALL_ROUTES_UX_AUDIT_JSON_END ===");

  const contrastRows: Record<string, number> = {};
  for (const row of report) {
    contrastRows[`${row.mode} ${row.route}`] = contrastNodeCount(row);
  }

  if (UPDATE_BASELINE) {
    const baseline: ContrastBaseline = {
      version: 1,
      // lint-date-helpers: allow — ratchet metadata, not runtime output
      updatedAt: new Date().toISOString().slice(0, 10),
      note: "Known serious color-contrast node counts per route+mode. The audit fails when a row grows; regenerate with UPDATE_UX_AUDIT_BASELINE=1.",
      rows: contrastRows,
    };
    writeFileSync(CONTRAST_BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    console.log(`Updated contrast baseline: ${CONTRAST_BASELINE_PATH}`);
    return;
  }

  const baseline = readContrastBaseline();
  for (const [key, count] of Object.entries(contrastRows)) {
    const allowed = baseline.rows[key] ?? 0;
    expect(
      count,
      `Serious color-contrast debt grew on ${key}: ${count} nodes (allowed ${allowed}). ` +
        `Fix the contrast or re-baseline explicitly with UPDATE_UX_AUDIT_BASELINE=1.`,
    ).toBeLessThanOrEqual(allowed);
  }
});
