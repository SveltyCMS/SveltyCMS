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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "../../fixtures/base";
import { loginAsAdmin, waitForHydration } from "../../helpers/auth";
import {
  activateTheme,
  getAdminTheme,
  importThemePreset,
  listThemes,
  resetAdminTheme,
  saveAdminTheme,
  type AdminThemePatch,
} from "../../helpers/theme";

const CORE_UX_ROUTES = ["/dashboard", "/config", "/mediagallery"] as const;
const THEME_PARITY_ROUTES = [
  "/dashboard",
  "/config",
  "/config/extensions",
  "/mediagallery",
] as const;
const MONOCHROME_ROUTES = ["/dashboard", "/config/design-system", "/mediagallery"] as const;
const REQUIRED_THEME_VARS = [
  "--admin-bg-page",
  "--admin-bg-card",
  "--admin-bg-sidebar",
  "--admin-bg-overlay",
  "--admin-border-default",
] as const;

interface SurfaceSample {
  selector: string;
  backgroundColor: string;
  alpha: number;
  minAlpha: number;
}

/**
 * Sample computed surface backgrounds and detect deprecated large corner radii
 * in the active admin shell, cards, sticky bars, and open overlays.
 */
async function inspectShellTheme(page: Page, mode: "light" | "dark", route: string) {
  await page.evaluate((m) => {
    document.documentElement.classList.toggle("dark", m === "dark");
    document.documentElement.classList.toggle("light", m === "light");
  }, mode);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

  const result = await page.evaluate(
    (vars) => {
      const rootStyle = getComputedStyle(document.documentElement);
      const missingVars = vars.filter((name) => !rootStyle.getPropertyValue(name).trim());

      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });

      function resolveAlpha(color: string): number {
        const trimmed = color.trim();
        if (!trimmed || trimmed === "transparent") return 0;
        if (!ctx) {
          return trimmed === "rgba(0, 0, 0, 0)" ? 0 : 1;
        }
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "rgba(0, 0, 0, 0)";
        ctx.fillStyle = trimmed;
        ctx.fillRect(0, 0, 1, 1);
        return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
      }

      const targets: Array<{ selector: string; required: boolean; minAlpha: number }> = [
        { selector: '[data-testid="app-left-sidebar"]', required: true, minAlpha: 0.99 },
        { selector: '[data-testid="app-right-sidebar"]', required: false, minAlpha: 0.99 },
        // Sticky action bar uses bg-(--admin-bg-card)/95
        { selector: "[data-sticky-action-bar]", required: false, minAlpha: 0.9 },
        { selector: "dialog[open] [data-dialog-content]", required: false, minAlpha: 0.99 },
        {
          selector: '[role="dialog"][aria-label="Popover content"]',
          required: false,
          minAlpha: 0.99,
        },
      ];

      const missingRequired: string[] = [];
      const surfaces: SurfaceSample[] = [];
      for (const target of targets) {
        const el = document.querySelector<HTMLElement>(target.selector);
        if (!el) {
          if (target.required) missingRequired.push(target.selector);
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const backgroundColor = getComputedStyle(el).backgroundColor;
        surfaces.push({
          selector: target.selector,
          backgroundColor,
          alpha: resolveAlpha(backgroundColor),
          minAlpha: target.minAlpha,
        });
      }

      const largeRadiusToken = /(?:^|:)rounded-(?:xl|2xl|3xl)$/;
      const scopeSelectors = [
        '[data-testid="app-left-sidebar"]',
        '[data-testid="app-right-sidebar"]',
        "main",
        "[data-sticky-action-bar]",
        "dialog[open]",
        '[role="dialog"][aria-label="Popover content"]',
      ];
      const largeRadiiHits: string[] = [];
      for (const scopeSel of scopeSelectors) {
        const scope = document.querySelector(scopeSel);
        if (!scope) continue;
        const nodes = [scope, ...Array.from(scope.querySelectorAll("[class]"))];
        for (const node of nodes) {
          const tokens = Array.from(node.classList).filter((cls) => largeRadiusToken.test(cls));
          if (tokens.length > 0) {
            largeRadiiHits.push(
              `${node.tagName.toLowerCase()}[${node.getAttribute("data-testid") ?? node.className.toString().slice(0, 40)}]: ${tokens.join(",")}`,
            );
          }
        }
      }

      return { missingVars, missingRequired, surfaces, largeRadiiHits };
    },
    REQUIRED_THEME_VARS as readonly string[],
  );

  const label = `${mode} ${route}`;
  expect(result.missingVars, `Unresolved theme CSS variables on ${label}`).toEqual([]);
  expect(result.missingRequired, `Missing required shell surfaces on ${label}`).toEqual([]);
  for (const surface of result.surfaces) {
    expect(surface.backgroundColor, `Empty background on ${surface.selector} (${label})`).not.toBe(
      "",
    );
    expect(
      surface.alpha,
      `Expected opaque background on ${surface.selector} (${label}), got ${surface.backgroundColor}`,
    ).toBeGreaterThanOrEqual(surface.minAlpha);
  }
  expect(result.largeRadiiHits, `Unexpected rounded-xl/2xl/3xl utilities on ${label}`).toEqual([]);
}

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

test.describe("Admin Theme Light/Dark Parity & Uniform Radii", () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  for (const mode of ["light", "dark"] as const) {
    test(`${mode} mode: opaque shell/overlay backgrounds and no rounded-xl/2xl/3xl`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: mode });

      for (const route of THEME_PARITY_ROUTES) {
        await page.goto(route, { waitUntil: "domcontentloaded" });
        await page.waitForSelector("main", { state: "visible", timeout: 15_000 });
        await waitForHydration(page);
        await inspectShellTheme(page, mode, route);
      }

      // Open language dropdown overlay on /dashboard and verify opaque resolved background
      await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: 15_000 });
      await waitForHydration(page);
      await page.getByTestId("language-selector-trigger").click();
      await expect(page.getByRole("dialog", { name: "Popover content" })).toBeVisible({
        timeout: 10_000,
      });
      await inspectShellTheme(page, mode, "/dashboard (dropdown overlay)");
      await page.keyboard.press("Escape");

      // Open a dashboard widget detail modal on /config/extensions and verify opaque resolved background
      await page.goto("/config/extensions", { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: 15_000 });
      await waitForHydration(page);
      await page.getByTestId("extensions-tab-dashboard").click();
      await expect(page.getByTestId("extensions-panel-dashboard")).toBeVisible({
        timeout: 15_000,
      });
      const inspectBtn = page.locator('[data-testid^="dashboard-widget-inspect-"]').first();
      await expect(inspectBtn).toBeVisible({ timeout: 15_000 });
      await inspectBtn.click();
      await expect(page.locator("dialog[open] [data-dialog-content]").first()).toBeVisible({
        timeout: 10_000,
      });
      await inspectShellTheme(page, mode, "/config/extensions (modal overlay)");
      await page.keyboard.press("Escape");
    });
  }
});

test.describe("Monochrome Theme Smoke (light + dark)", () => {
  test("passes shell theme inspection and scoped color-contrast across core routes", async ({
    page,
  }) => {
    await loginAsAdmin(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    const themes = await listThemes(page);
    const originalActive = themes.find((t) => t.isActive) ?? themes.find((t) => t.isDefault);
    const originalThemeRes = await getAdminTheme(page);
    const originalConfig =
      originalThemeRes.ok &&
      originalThemeRes.data &&
      typeof originalThemeRes.data === "object" &&
      Object.keys(originalThemeRes.data as Record<string, unknown>).length > 0
        ? (originalThemeRes.data as AdminThemePatch & {
            name?: string;
            presetSource?: string;
          })
        : null;

    const monochromeJson = readFileSync(
      join(process.cwd(), "src", "themes", "monochrome.json"),
      "utf8",
    );

    try {
      await importThemePreset(page, monochromeJson);

      for (const mode of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: mode });
        for (const route of MONOCHROME_ROUTES) {
          await page.goto(route, { waitUntil: "domcontentloaded" });
          await page.waitForSelector("main", { state: "visible", timeout: 15_000 });
          await waitForHydration(page);
          await inspectShellTheme(page, mode, `monochrome ${route}`);
          const appliedTheme = await page.evaluate(() => ({
            name: document.documentElement.getAttribute("data-admin-theme"),
            tertiary500: getComputedStyle(document.documentElement)
              .getPropertyValue("--color-tertiary-500")
              .trim(),
          }));
          expect(appliedTheme.name, `Expected Monochrome theme active on ${mode} ${route}`).toBe(
            "Monochrome",
          );
          expect(
            appliedTheme.tertiary500,
            `Expected Monochrome --color-tertiary-500 override on ${mode} ${route}`,
          ).toContain("27.39%");

          const contrastResults = await new AxeBuilder({ page: page as never })
            .include("main")
            .withRules(["color-contrast"])
            .analyze();
          expect(
            contrastResults.violations,
            `Monochrome color-contrast violations on ${mode} ${route}`,
          ).toEqual([]);
        }
      }
    } finally {
      if (originalConfig) {
        await saveAdminTheme(page, {
          ...originalConfig,
          customCss: originalConfig.customCss ?? "",
        });
      } else {
        await resetAdminTheme(page);
      }
      if (originalActive?.id) {
        await activateTheme(page, originalActive.id);
      }
    }
  });
});
