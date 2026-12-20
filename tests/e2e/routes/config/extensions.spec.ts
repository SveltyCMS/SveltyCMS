/**
 * @file tests/e2e/routes/config/extensions.spec.ts
 * @description E2E for /config/extensions — tabs, plugins grid, marketplace type filter, widget cards.
 */

import { test, expect, type Page } from "../../fixtures";
import { loginAsAdmin, waitForHydration } from "../../helpers/auth";

const ACTION_TIMEOUT = 20_000;

async function goExtensions(page: Page) {
  await loginAsAdmin(page, "/config/extensions");
  if (!page.url().includes("/config/extensions")) {
    await page.goto("/config/extensions", { waitUntil: "domcontentloaded", timeout: 30_000 });
  }
  await expect(page.getByTestId("page-title")).toBeVisible({ timeout: ACTION_TIMEOUT });
  await expect(page.getByTestId("page-title")).toContainText(/extension/i);
  await expect(page.getByTestId("extensions-page")).toBeVisible({ timeout: ACTION_TIMEOUT });
  // Tabs render in SSR HTML; clicking one before hydration is a silent no-op
  // (observed: the panel stayed on "Plugins" and the widgets tab never rendered).
  await waitForHydration(page);
}

// Tests are independent (read-only shell assertions) — no serial mode needed,
// so the file parallelizes across workers on local runs.
test.use({ storageState: { cookies: [], origins: [] } });

test.describe("Extension Management", () => {
  test.setTimeout(90_000);

  test("loads with tabs and plugins panel", async ({ page }) => {
    await goExtensions(page);
    await expect(page.getByTestId("extensions-tabs")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-widgets")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-dashboard")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-plugins")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-marketplace")).toBeVisible();
    // The page now opens on the widgets tab and the panel testid is derived from
    // it, so select the plugins panel explicitly before asserting it.
    await expect(page.getByTestId("extensions-panel-widgets")).toBeVisible();
    await page.getByTestId("extensions-tab-plugins").click();
    await expect(page.getByTestId("extensions-panel-plugins")).toBeVisible();
    await expect(page.getByTestId("plugins-view")).toBeVisible();
  });

  test("switching tabs updates panel and shares SMART_TABLE_TOOLBAR rhythm", async ({ page }) => {
    await goExtensions(page);
    const tabs = [
      { tab: "widgets", panel: "extensions-panel-widgets" },
      { tab: "dashboard", panel: "extensions-panel-dashboard" },
      { tab: "plugins", panel: "extensions-panel-plugins" },
      { tab: "marketplace", panel: "extensions-panel-marketplace" },
    ] as const;
    const expectedToolbarClasses = [
      "flex",
      "flex-wrap",
      "items-center",
      "justify-between",
      "gap-2",
      "my-2!",
    ];

    for (const { tab, panel } of tabs) {
      await page.getByTestId(`extensions-tab-${tab}`).click();
      const panelLoc = page.getByTestId(panel);
      await expect(panelLoc).toBeVisible({ timeout: ACTION_TIMEOUT });

      // Every extension tab shares SMART_TABLE_TOOLBAR with a search input
      const toolbar = panelLoc
        .locator("div.flex.flex-wrap.items-center.justify-between.gap-2")
        .first();
      await expect(toolbar, `${tab} tab must render SMART_TABLE_TOOLBAR`).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      for (const cls of expectedToolbarClasses) {
        await expect(toolbar, `${tab} toolbar missing ${cls}`).toHaveClass(
          new RegExp(`(^|\\s)${cls.replace("!", "\\!")}(\\s|$)`),
        );
      }
      await expect(
        toolbar.locator('input[type="search"]').first(),
        `${tab} toolbar must contain a search input`,
      ).toBeVisible({ timeout: ACTION_TIMEOUT });
    }
  });

  test("plugins grid or empty state is present with search and status filter", async ({ page }) => {
    await goExtensions(page);
    await page.getByTestId("extensions-tab-plugins").click();
    await expect(page.getByTestId("extensions-panel-plugins")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });

    const search = page.getByTestId("plugins-search");
    await expect(search).toBeVisible({ timeout: ACTION_TIMEOUT });
    const statusGroup = page.getByTestId("extensions-panel-plugins").getByRole("group");
    await expect(statusGroup.getByRole("button", { name: /^all\b/i })).toBeVisible();
    await expect(statusGroup.getByRole("button", { name: /^active\b/i })).toBeVisible();
    await expect(statusGroup.getByRole("button", { name: /^disabled\b/i })).toBeVisible();

    await expect(
      page.getByTestId("plugins-grid").or(page.getByTestId("plugins-empty")).first(),
    ).toBeVisible({ timeout: ACTION_TIMEOUT });

    const cards = page.locator("[data-plugin-id]");
    const initialCount = await cards.count();
    if (initialCount > 0) {
      const firstId = (await cards.first().getAttribute("data-plugin-id")) ?? "";
      expect(firstId.length).toBeGreaterThan(0);

      // Search matches the existing plugin id
      await search.fill(firstId);
      await expect(page.getByTestId(`plugin-card-${firstId}`)).toBeVisible();

      // Switch inside plugin-toggle wrapper exposes aria-checked
      const toggleSwitch = page.getByTestId(`plugin-toggle-${firstId}`).getByRole("switch");
      await expect(toggleSwitch).toBeVisible();
      const checked = await toggleSwitch.getAttribute("aria-checked");
      expect(["true", "false"]).toContain(checked);

      // Non-matching search triggers empty state and clearing restores cards
      await search.fill("zzzz-no-such-plugin-xyz");
      await expect(page.getByTestId("plugins-empty")).toBeVisible({ timeout: ACTION_TIMEOUT });
      await search.fill("");
      await expect(cards).toHaveCount(initialCount);

      // Status filter buttons align with switch aria-checked state
      await statusGroup.getByRole("button", { name: /^active\b/i }).click();
      const activeCount = await cards.count();
      for (let i = 0; i < activeCount; i++) {
        const pluginId = (await cards.nth(i).getAttribute("data-plugin-id")) ?? "";
        await expect(
          page.getByTestId(`plugin-toggle-${pluginId}`).getByRole("switch"),
        ).toHaveAttribute("aria-checked", "true");
      }

      await statusGroup.getByRole("button", { name: /^disabled\b/i }).click();
      const disabledCount = await cards.count();
      for (let i = 0; i < disabledCount; i++) {
        const pluginId = (await cards.nth(i).getAttribute("data-plugin-id")) ?? "";
        await expect(
          page.getByTestId(`plugin-toggle-${pluginId}`).getByRole("switch"),
        ).toHaveAttribute("aria-checked", "false");
      }

      expect(activeCount + disabledCount).toBe(initialCount);
      await statusGroup.getByRole("button", { name: /^all\b/i }).click();
      await expect(cards).toHaveCount(initialCount);
    }
  });

  test("marketplace type filter filters the catalog incl. dashboard", async ({ page }) => {
    await goExtensions(page);

    // The in-app marketplace fetches the remote catalog via GET /api/marketplace.
    // That is an external network boundary (no endpoint in this build) — mock it
    // so the type-filter journey is deterministic and offline.
    const catalog = [
      {
        id: "mock-dashboard-a",
        name: "Mock Dashboard Widget A",
        description: "A dashboard widget for tests",
        version: "1.0.0",
        author: "SveltyCMS",
        type: "dashboard",
        license: "free",
        price: 0,
        downloads: 42,
      },
      {
        id: "mock-dashboard-b",
        name: "Mock KPI Card",
        description: "Paid dashboard widget",
        version: "2.1.0",
        author: "SveltyCMS",
        type: "dashboard",
        license: "paid",
        price: 4.99,
        downloads: 7,
      },
      {
        id: "mock-plugin-a",
        name: "Mock Plugin",
        description: "A plugin for tests",
        version: "0.9.0",
        author: "SveltyCMS",
        type: "plugin",
        license: "freemium",
        price: 0,
        downloads: 3,
      },
      {
        id: "mock-theme-a",
        name: "Mock Theme",
        description: "A theme for tests",
        version: "3.0.0",
        author: "SveltyCMS",
        type: "theme",
        license: "free",
        price: 0,
        downloads: 11,
      },
    ];
    await page.route("**/api/marketplace**", async (route) => {
      const type = new URL(route.request().url()).searchParams.get("type");
      const items = type && type !== "all" ? catalog.filter((i) => i.type === type) : catalog;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: { items, remoteAvailable: false, source: "local" },
        }),
      });
    });

    await page
      .getByTestId("extensions-tab-marketplace")
      .or(page.getByTestId("extensions-marketplace"))
      .first()
      .click();
    await expect(page.getByTestId("marketplace-catalog")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });

    // Type filter exists and offers the `dashboard` category.
    // Regression guard: the Select component previously dropped `data_testid`, so
    // `marketplace-type-filter` was missing from the DOM (fixed in
    // src/components/ui/select.svelte). Assert the real testid so the attribute
    // can never silently disappear again.
    const typeFilter = page.getByTestId("marketplace-type-filter");
    await expect(typeFilter).toBeVisible();
    // Native <select> options are never "visible" to Playwright — assert
    // presence (attached) + count instead of visibility.
    await expect(typeFilter.locator("option", { hasText: /dashboard widgets/i })).toHaveCount(1);

    // Unfiltered grid shows every mocked catalog card incl. license badges.
    await expect(page.getByTestId("marketplace-card-mock-dashboard-a")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("marketplace-card-mock-plugin-a")).toBeVisible();
    await expect(page.getByTestId("marketplace-license-mock-dashboard-b")).toContainText(/paid/i);
    await expect(page.getByTestId("marketplace-card-mock-dashboard-b")).toContainText("€4.99");

    // Select Dashboard widgets + refresh → only dashboard cards remain.
    await typeFilter.selectOption({ label: "Dashboard widgets" });
    await page.getByTestId("marketplace-refresh").click();
    await expect(page.getByTestId("marketplace-card-mock-dashboard-a")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("marketplace-card-mock-dashboard-b")).toBeVisible();
    await expect(page.getByTestId("marketplace-card-mock-plugin-a")).toHaveCount(0);
    await expect(page.getByTestId("marketplace-card-mock-theme-a")).toHaveCount(0);
  });

  test("widgets tab renders dashboard widget cards", async ({ page }) => {
    await goExtensions(page);
    await page.getByTestId("extensions-tab-widgets").click();

    // Widget dashboard: stats + grid with installed widget cards (core widgets
    // are registered per install, so the grid is never empty on a seeded system).
    await expect(page.getByTestId("widget-stats")).toBeVisible({ timeout: ACTION_TIMEOUT });
    const grid = page.getByTestId("widget-grid");
    await expect(grid).toBeVisible({ timeout: ACTION_TIMEOUT });
    const cardCount = await grid.locator(":scope > *").count();
    expect(cardCount, "widget grid must render at least one widget card").toBeGreaterThan(0);
  });
});
