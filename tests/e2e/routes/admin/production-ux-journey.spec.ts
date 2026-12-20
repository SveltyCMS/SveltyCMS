/**
 * @file tests/e2e/routes/admin/production-ux-journey.spec.ts
 * @description Comprehensive real-user Production UX E2E journey suite covering
 *   end-to-end administrative, editorial, security, and extensibility workflows.
 *
 * Exercises full client-to-server persistence across reloads with zero browser
 * exceptions (`attachZeroErrorGuard` / `assertNoZeroErrors`), zero forced clicks,
 * and zero fixed sleeps.
 *
 * ### Features:
 * - System Settings persistence, reload verification, restore, and dirty-state discard guard
 * - Dashboard widget addition, density toggle persistence across reload, and clean reset
 * - Complex multi-widget editorial CRUD (Input, Slug, RichText, Number, Checkbox, Email,
 *   Select, Relation), revision update, optimistic-lock `409 VERSION_CONFLICT` protection,
 *   and soft-delete → `/config/trash` → restore lifecycle
 * - Enterprise RBAC boundary verifying Editor access to editorial views and strict `403`
 *   enforcement on admin-only System Settings UI and API
 * - Extensions management tab rendering (Widgets, Plugins, Marketplace) and live plugin
 *   toggle persistence across reload with clean restoration
 */

import { expect, test, type Page } from "../../fixtures";
import {
  prepareTestUser,
  primeCsrfHeaders,
  resetAndSeedDatabase,
  TEST_API_HEADERS,
} from "../../helpers/api";
import { loginAsAdmin, loginAsEditor, waitForHydration } from "../../helpers/auth";
import { openCollectionEntries } from "../../helpers/collection-builder-flow";
import { confirmModal } from "../../helpers/confirm-modal";
import { dismissCookieConsent, seedCookieConsent } from "../../helpers/cookie-consent";
import { fillUntil, runAfterHydration } from "../../helpers/hydration";
import { dismissCookieBannerIfPresent } from "../../helpers/stable";
import { assertNoZeroErrors, attachZeroErrorGuard } from "../../helpers/zero-error-guard";

const ACTION_TIMEOUT = 20_000;

test.describe.configure({ mode: "serial", timeout: 180_000 });
test.use({ storageState: { cookies: [], origins: [] } });

interface SeededCollection {
  id: string;
  name: string;
}

interface EntryWritePayload {
  success?: boolean;
  data?: {
    _id?: string;
    id?: string;
    title?: string;
    updatedAt?: string;
  };
  _id?: string;
  id?: string;
  message?: string;
}

/** Navigate to `/config/system-settings?group=<group>` as an authenticated admin. */
async function openSystemSettingsGroup(page: Page, group: string): Promise<void> {
  const target = `/config/system-settings?group=${group}`;
  if (page.url().includes("/login") || page.url() === "about:blank" || page.url() === "") {
    await loginAsAdmin(page, target);
  } else {
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
  }
  if (page.url().includes("/login")) {
    await loginAsAdmin(page, target);
  }
  await expect(page).toHaveURL(/\/config\/system-settings/, {
    timeout: ACTION_TIMEOUT,
  });
  await expect(page.getByTestId("system-settings-page")).toBeVisible({
    timeout: ACTION_TIMEOUT,
  });
  await expect(page.getByTestId(`settings-panel-${group}`)).toBeVisible({
    timeout: ACTION_TIMEOUT,
  });
  await waitForHydration(page);
}

/** Navigate to `/dashboard` as an authenticated admin and verify shell readiness. */
async function openDashboard(page: Page): Promise<void> {
  if (page.url().includes("/login") || page.url() === "about:blank" || page.url() === "") {
    await loginAsAdmin(page, "/dashboard");
  } else {
    await page.goto("/dashboard", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
  }
  if (page.url().includes("/login")) {
    await loginAsAdmin(page, "/dashboard");
  }
  await expect(page).toHaveURL(/\/dashboard/, { timeout: ACTION_TIMEOUT });
  await waitForHydration(page);
  await expect(page.getByTestId("dashboard-toolbar")).toBeVisible({
    timeout: ACTION_TIMEOUT,
  });
}

/** Navigate to `/config/extensions` as an authenticated admin and wait for hydration. */
async function openExtensions(page: Page): Promise<void> {
  if (page.url().includes("/login") || page.url() === "about:blank" || page.url() === "") {
    await loginAsAdmin(page, "/config/extensions");
  } else {
    await page.goto("/config/extensions", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
  }
  if (page.url().includes("/login")) {
    await loginAsAdmin(page, "/config/extensions");
  }
  await expect(page).toHaveURL(/\/config\/extensions/, {
    timeout: ACTION_TIMEOUT,
  });
  await expect(page.getByTestId("extensions-page")).toBeVisible({
    timeout: ACTION_TIMEOUT,
  });
  await waitForHydration(page);
}

/** Provision a collection schema through `/api/testing` and fail loudly on rejection. */
async function createTestCollection(
  page: Page,
  schema: Record<string, unknown>,
): Promise<SeededCollection> {
  const response = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data: { action: "create-collection", schema },
  });
  expect(response.ok(), `create-collection failed: HTTP ${response.status()}`).toBe(true);
  const body = (await response.json()) as {
    success?: boolean;
    message?: string;
  };
  expect(
    body.success,
    `create-collection rejected: ${body.message ?? JSON.stringify(body).slice(0, 300)}`,
  ).toBe(true);
  const id = String(schema._id);
  const name = String(schema.name);
  return { id, name };
}

/** Await a collection write response (`POST` or `PATCH`) and assert HTTP 2xx. */
async function waitForCollectionWrite(page: Page, method: "POST" | "PATCH", label: string) {
  const response = await page.waitForResponse(
    (res) => {
      if (res.request().method() !== method) return false;
      const pathname = new URL(res.url()).pathname;
      return pathname.startsWith("/api/collections/") && !pathname.endsWith("/drafts");
    },
    { timeout: 25_000 },
  );
  if (!response.ok()) {
    const body = await response.text();
    throw new Error(`${label} failed with HTTP ${response.status()}: ${body.slice(0, 400)}`);
  }
  return response;
}

/** Extract entry ID from collection create/read API responses. */
function extractEntryId(payload: EntryWritePayload): string {
  const id = payload.data?._id ?? payload.data?.id ?? payload._id ?? payload.id ?? "";
  expect(id.length, `Expected non-empty entry ID in ${JSON.stringify(payload)}`).toBeGreaterThan(0);
  return id;
}

/** Normalize widget option label check for Dashboard Add Widget menu. */
const PREFERRED_DASHBOARD_WIDGETS = [/collection list/i, /system health/i, /last 5 content/i];

test.describe("Production UX End-to-End Journeys", () => {
  test.beforeEach(async ({ page }) => {
    attachZeroErrorGuard(page);
    await seedCookieConsent(page);
    await resetAndSeedDatabase(page);
    await dismissCookieConsent(page);
    await dismissCookieBannerIfPresent(page);
  });

  test.afterEach(async ({ page }) => {
    assertNoZeroErrors(page);
  });

  test("1. System Settings persistence, reload verification, and dirty-state discard guard", async ({
    page,
  }) => {
    await openSystemSettingsGroup(page, "cache");

    const schemaField = page.getByTestId("settings-field-CACHE_TTL_SCHEMA");
    await expect(schemaField).toBeVisible({ timeout: ACTION_TIMEOUT });
    const input = schemaField.locator("input").first();
    await expect(input).toBeVisible({ timeout: ACTION_TIMEOUT });

    const groupSave = page.getByTestId("settings-group-save");
    const groupDiscard = page.getByTestId("settings-group-discard");

    await expect(groupSave).toBeDisabled({ timeout: ACTION_TIMEOUT });

    const originalValue = await input.inputValue();
    const unsavedDraft = originalValue === "180" ? "185" : "180";
    const persistedValue = originalValue === "360" ? "365" : "360";

    // Part A: Dirty-state discard resets unsaved edits cleanly
    await fillUntil(
      page,
      input,
      unsavedDraft,
      () => expect(groupSave).toBeEnabled({ timeout: 2_000 }),
      { timeout: ACTION_TIMEOUT },
    );
    await expect(groupDiscard).toBeEnabled({ timeout: ACTION_TIMEOUT });
    await groupDiscard.click();
    await expect(groupSave).toBeDisabled({ timeout: ACTION_TIMEOUT });
    await expect(input).toHaveValue(originalValue, { timeout: ACTION_TIMEOUT });

    // Part B: Save, reload, assert persisted value, then restore original cleanly
    try {
      await fillUntil(
        page,
        input,
        persistedValue,
        () => expect(groupSave).toBeEnabled({ timeout: 2_000 }),
        { timeout: ACTION_TIMEOUT },
      );
      await groupSave.click();
      await expect(groupSave.getByText(/saved/i)).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      await expect(groupSave).toBeDisabled({ timeout: ACTION_TIMEOUT });

      await openSystemSettingsGroup(page, "cache");
      const reloadedInput = page
        .getByTestId("settings-field-CACHE_TTL_SCHEMA")
        .locator("input")
        .first();
      await expect(reloadedInput).toHaveValue(persistedValue, {
        timeout: ACTION_TIMEOUT,
      });
    } finally {
      await openSystemSettingsGroup(page, "cache");
      const restoreInput = page
        .getByTestId("settings-field-CACHE_TTL_SCHEMA")
        .locator("input")
        .first();
      const currentAfter = await restoreInput.inputValue();
      if (currentAfter !== originalValue) {
        const restoreSave = page.getByTestId("settings-group-save");
        await fillUntil(
          page,
          restoreInput,
          originalValue,
          () => expect(restoreSave).toBeEnabled({ timeout: 2_000 }),
          { timeout: ACTION_TIMEOUT },
        );
        await restoreSave.click();
        await expect(restoreSave).toBeDisabled({ timeout: ACTION_TIMEOUT });
      }
    }
  });

  test("2. Dashboard customization: add widget, toggle density, persist across reload, and reset", async ({
    page,
  }) => {
    await openDashboard(page);

    // Ensure no system error headings rendered on the dashboard
    await expect(page.getByRole("heading", { name: /system error/i })).toHaveCount(0);

    // Start from a clean board if reset is available
    const resetBtn = page.getByTestId("dashboard-reset-widgets");
    if (await resetBtn.isVisible()) {
      await resetBtn.click();
      await expect(page.getByTestId("dashboard-empty-state")).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
    }

    const densityToggle = page.getByTestId("dashboard-density-toggle");
    await expect(densityToggle).toBeVisible({ timeout: ACTION_TIMEOUT });
    const initialDensity = await page.evaluate(
      () => window.localStorage.getItem("svelty_dashboard_density") ?? "normal",
    );

    try {
      // Open Add Widget menu and add a real widget
      const addTrigger = page
        .getByTestId("dashboard-add-widget")
        .or(page.getByTestId("dashboard-add-first-widget"))
        .first();
      await expect(addTrigger).toBeVisible({ timeout: ACTION_TIMEOUT });
      await addTrigger.click();

      const widgetMenu = page.getByTestId("dashboard-widget-menu");
      await expect(widgetMenu).toBeVisible({ timeout: ACTION_TIMEOUT });

      const menuItems = widgetMenu.getByRole("menuitem");
      const itemCount = await menuItems.count();
      expect(itemCount, "Dashboard must expose at least one addable widget").toBeGreaterThan(0);

      let chosenItem = menuItems.first();
      for (const pattern of PREFERRED_DASHBOARD_WIDGETS) {
        const candidate = menuItems.filter({ hasText: pattern }).first();
        if ((await candidate.count()) > 0) {
          chosenItem = candidate;
          break;
        }
      }
      await chosenItem.click();

      // Verify widget tile appears in the grid without error cards
      await expect(page.getByTestId("dashboard-widget-grid")).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      await expect(page.locator("[data-widget-id]").first()).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      const addedWidgetCount = await page.locator("[data-widget-id]").count();
      expect(addedWidgetCount).toBeGreaterThanOrEqual(1);

      // Toggle density and assert state flip
      const expectedDensity = initialDensity === "compact" ? "normal" : "compact";
      await densityToggle.click();
      await expect
        .poll(() => page.evaluate(() => window.localStorage.getItem("svelty_dashboard_density")), {
          timeout: ACTION_TIMEOUT,
        })
        .toBe(expectedDensity);

      // Reload /dashboard and assert both widget layout and density persisted
      await openDashboard(page);
      await expect(page.getByTestId("dashboard-widget-grid")).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      await expect(page.locator("[data-widget-id]").first()).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      expect(await page.locator("[data-widget-id]").count()).toBeGreaterThanOrEqual(1);
      const persistedDensity = await page.evaluate(() =>
        window.localStorage.getItem("svelty_dashboard_density"),
      );
      expect(persistedDensity).toBe(expectedDensity);
    } finally {
      // Restore initial density and clean up dashboard widgets
      const currentDensity = await page.evaluate(
        () => window.localStorage.getItem("svelty_dashboard_density") ?? "normal",
      );
      if (currentDensity !== initialDensity && (await densityToggle.isVisible())) {
        await densityToggle.click();
      }
      const cleanupReset = page.getByTestId("dashboard-reset-widgets");
      if (await cleanupReset.isVisible()) {
        await cleanupReset.click();
        await expect(page.getByTestId("dashboard-empty-state")).toBeVisible({
          timeout: ACTION_TIMEOUT,
        });
      }
    }
  });

  test("3. Full editorial CRUD lifecycle with multi-widget schema, optimistic-lock 409, and trash restore", async ({
    page,
  }) => {
    const suffix = Date.now().toString(36);
    const authorsCol = await createTestCollection(page, {
      _id: `authors${suffix}`,
      name: `authors${suffix}`,
      path: `/collection/authors${suffix}`,
      status: "publish",
      fields: [
        {
          db_fieldName: "name",
          label: "Name",
          widget: { Name: "Input" },
          type: "string",
          required: true,
        },
        {
          db_fieldName: "bio",
          label: "Bio",
          widget: { Name: "Input" },
          type: "string",
        },
      ],
    });

    const articlesCol = await createTestCollection(page, {
      _id: `articles${suffix}`,
      name: `articles${suffix}`,
      path: `/collection/articles${suffix}`,
      status: "publish",
      revision: true,
      fields: [
        {
          db_fieldName: "title",
          label: "Title",
          widget: { Name: "Input" },
          type: "string",
          required: true,
        },
        {
          db_fieldName: "slug",
          label: "Slug",
          widget: { Name: "Slug" },
          type: "string",
        },
        {
          db_fieldName: "body",
          label: "Body",
          widget: { Name: "RichText" },
          type: "string",
        },
        {
          db_fieldName: "readMinutes",
          label: "Read Minutes",
          widget: { Name: "Number" },
          type: "number",
          min: 1,
          max: 120,
        },
        {
          db_fieldName: "featured",
          label: "Featured",
          widget: { Name: "Checkbox" },
          type: "boolean",
        },
        {
          db_fieldName: "contactEmail",
          label: "Contact Email",
          widget: { Name: "Email" },
          type: "string",
        },
        {
          db_fieldName: "category",
          label: "Category",
          widget: { Name: "Select" },
          type: "string",
          options: [
            { label: "Engineering", value: "engineering" },
            { label: "Product", value: "product" },
            { label: "Security", value: "security" },
          ],
        },
        {
          db_fieldName: "author",
          label: "Author",
          widget: { Name: "Relation" },
          relation: authorsCol.id,
          displayField: "name",
        },
      ],
    });

    // Authenticate and prime CSRF headers for API calls
    await loginAsAdmin(page, "/dashboard");
    await primeCsrfHeaders(page);

    // Seed an Author entry via the real collections API
    const authorRes = await page.request.post(`/api/collections/${authorsCol.id}`, {
      data: {
        name: "Ada Lovelace",
        bio: "Principal Systems Architect",
        status: "publish",
      },
    });
    expect(authorRes.ok(), `Create author failed: HTTP ${authorRes.status()}`).toBe(true);
    const authorId = extractEntryId((await authorRes.json()) as EntryWritePayload);

    let articleId = "";

    try {
      // Open Articles collection in real Admin UI
      await openCollectionEntries(page, articlesCol.id);
      await waitForHydration(page);

      const createBtn = page
        .getByTestId("entry-list-action-create")
        .or(page.getByRole("button", { name: /create new entry|create/i }))
        .first();
      await expect(createBtn).toBeVisible({ timeout: ACTION_TIMEOUT });

      const titleInput = page
        .getByRole("textbox", { name: /^title$/i })
        .or(page.locator('input[name="title"]').first());

      // Client-side mode switch from list to create form
      await expect(async () => {
        if (!(await titleInput.isVisible())) {
          await createBtn.click({ timeout: 5_000 });
        }
        await expect(titleInput).toBeVisible({ timeout: 3_000 });
      }).toPass({ timeout: 30_000, intervals: [1_000, 2_000, 3_000] });

      const originalTitle = "Production Architecture Guide";
      const customSlug = "production-architecture-guide";
      const bodyText = "End-to-end verified rich text content for SveltyCMS.";
      const contactEmail = "editorial@sveltycms.dev";

      // Fill Input (Title)
      await titleInput.fill(originalTitle);

      // Fill Slug
      const slugInput = page
        .getByTestId("slug-input")
        .or(page.locator('input[name="slug"]'))
        .first();
      await expect(slugInput).toBeVisible({ timeout: ACTION_TIMEOUT });
      await slugInput.fill(customSlug);

      // Fill RichText (Body)
      const richTextEditor = page.locator(".ProseMirror[contenteditable='true']").first();
      await expect(richTextEditor).toBeVisible({ timeout: ACTION_TIMEOUT });
      await richTextEditor.click();
      await page.keyboard.type(bodyText);

      // Fill Number (Read Minutes)
      const readMinutesInput = page
        .locator('input[type="number"], input[name="readMinutes"]')
        .first();
      await expect(readMinutesInput).toBeVisible({ timeout: ACTION_TIMEOUT });
      await readMinutesInput.fill("12");

      // Toggle Checkbox (Featured)
      const featuredCheckbox = page
        .locator('input[type="checkbox"][name="featured"], input[type="checkbox"]')
        .first();
      await expect(featuredCheckbox).toBeAttached({ timeout: ACTION_TIMEOUT });
      await runAfterHydration(page, async () => {
        await featuredCheckbox.focus();
        await page.keyboard.press("Space");
      });
      await expect(featuredCheckbox).toBeChecked({ timeout: ACTION_TIMEOUT });

      // Fill Email (Contact Email)
      const emailInput = page.locator('input[type="email"], input[name="contactEmail"]').first();
      await expect(emailInput).toBeVisible({ timeout: ACTION_TIMEOUT });
      await emailInput.fill(contactEmail);

      // Select Category (target the actual <select> / combobox, not the token-picker button)
      const categorySelect = page
        .locator('select[name="category"], select[id*="category"]')
        .or(page.getByRole("combobox", { name: /^category$/i }))
        .or(page.locator("select").first())
        .first();
      await expect(categorySelect).toBeVisible({ timeout: ACTION_TIMEOUT });
      await categorySelect.selectOption("engineering");

      // Save the entry and capture created ID
      const saveBtn = page.getByRole("button", { name: /^save$/i }).first();
      await expect(saveBtn).toBeEnabled({ timeout: ACTION_TIMEOUT });
      const createPromise = waitForCollectionWrite(page, "POST", "Create Article Entry");
      await saveBtn.click();
      const createRes = await createPromise;
      articleId = extractEntryId((await createRes.json()) as EntryWritePayload);

      // Reload list and open the created entry in Edit mode (?edit=<id>)
      await openCollectionEntries(page, articlesCol.id);
      const createdRow = page.getByRole("row").filter({ hasText: originalTitle }).first();
      await expect(createdRow).toBeVisible({ timeout: ACTION_TIMEOUT });
      await createdRow.click();
      await expect(page).toHaveURL(/\?.*edit=/i, { timeout: ACTION_TIMEOUT });
      await waitForHydration(page);

      // Assert all multi-widget values persisted across reload
      await expect(titleInput).toHaveValue(originalTitle, {
        timeout: ACTION_TIMEOUT,
      });
      await expect(slugInput).toHaveValue(customSlug, {
        timeout: ACTION_TIMEOUT,
      });
      await expect(richTextEditor).toContainText(bodyText, {
        timeout: ACTION_TIMEOUT,
      });
      await expect(readMinutesInput).toHaveValue("12", {
        timeout: ACTION_TIMEOUT,
      });
      await expect(featuredCheckbox).toBeChecked({ timeout: ACTION_TIMEOUT });
      await expect(emailInput).toHaveValue(contactEmail, {
        timeout: ACTION_TIMEOUT,
      });
      await expect(categorySelect).toHaveValue("engineering", {
        timeout: ACTION_TIMEOUT,
      });

      // Edit Article and save a second revision
      const updatedTitle = "Production Architecture Guide (Rev 2)";
      await titleInput.fill(updatedTitle);
      const patchPromise = waitForCollectionWrite(page, "PATCH", "Update Article Revision 2");
      await saveBtn.click();
      await patchPromise;

      // Verify updated entry via GET /api/collections/:id/:entryId
      const getRes = await page.request.get(`/api/collections/${articlesCol.id}/${articleId}`);
      expect(getRes.ok(), `GET updated entry failed: HTTP ${getRes.status()}`).toBe(true);
      const getBody = (await getRes.json()) as EntryWritePayload;
      expect(getBody.data?.title).toBe(updatedTitle);

      // Verify optimistic-lock 409 VERSION_CONFLICT when sending a stale If-Match / expectedVersion
      const conflictRes = await page.request.patch(
        `/api/collections/${articlesCol.id}/${articleId}`,
        {
          headers: {
            "If-Match": '"1970-01-01T00:00:00.000Z"',
          },
          data: {
            title: "Stale Concurrent Overwrite",
            expectedVersion: "1970-01-01T00:00:00.000Z",
          },
        },
      );
      expect(conflictRes.status(), "Stale edit must be rejected with HTTP 409").toBe(409);
      const conflictText = await conflictRes.text();
      expect(conflictText).toContain("VERSION_CONFLICT");

      // Soft-delete the entry and verify it appears in /config/trash
      const deleteRes = await page.request.delete(
        `/api/collections/${articlesCol.id}/${articleId}`,
      );
      expect(deleteRes.ok(), `Soft-delete failed: HTTP ${deleteRes.status()}`).toBe(true);

      await page.goto("/config/trash", {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      await expect(page.getByTestId("trash-page")).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });
      await waitForHydration(page);

      const trashRow = page.getByTestId(`trash-row-${articleId}`);
      await expect(trashRow).toBeVisible({ timeout: ACTION_TIMEOUT });
      await expect(trashRow).toContainText(updatedTitle);

      // Restore from /config/trash via real confirmation modal
      await trashRow.getByTestId("trash-restore").click();
      await confirmModal(page);
      await expect(trashRow).toHaveCount(0, { timeout: ACTION_TIMEOUT });

      // Verify the entry is restored and readable again
      const restoredRes = await page.request.get(`/api/collections/${articlesCol.id}/${articleId}`);
      expect(restoredRes.ok(), `Restored entry GET failed: HTTP ${restoredRes.status()}`).toBe(
        true,
      );
      const restoredBody = (await restoredRes.json()) as EntryWritePayload;
      expect(restoredBody.data?.title).toBe(updatedTitle);
    } finally {
      // Clean up seeded entries
      if (articleId) {
        await page.request.delete(`/api/collections/${articlesCol.id}/${articleId}?permanent=true`);
      }
      await page.request.delete(`/api/collections/${authorsCol.id}/${authorId}?permanent=true`);
    }
  });

  test("4. Enterprise RBAC boundary: Editor can load editorial views but is blocked (403) from System Settings UI & API", async ({
    page,
  }) => {
    await prepareTestUser(page, "editor");
    await loginAsEditor(page, "/user");
    await waitForHydration(page);

    // Editor can load their authenticated profile/editorial view without admin area
    await expect(page.getByTestId("user-identity-panel")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("user-admin-area")).toHaveCount(0);

    // Editor cannot access admin-only /config/system-settings in the browser
    await page.goto("/config/system-settings?group=cache", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await expect(async () => {
      const url = page.url();
      const redirectedAway = !url.includes("/config/system-settings");
      const deniedBanner = await page
        .getByRole("heading", { level: 1, name: /^(401|403)$/ })
        .or(page.getByText(/insufficient permissions|forbidden|unauthorized|access denied/i))
        .first()
        .isVisible();
      expect(
        redirectedAway || deniedBanner,
        `Editor must not access /config/system-settings (current URL: ${url})`,
      ).toBe(true);
    }).toPass({ timeout: ACTION_TIMEOUT, intervals: [500, 1_000, 2_000] });
    await expect(page.getByTestId("settings-panel-cache")).toHaveCount(0);

    // Editor cannot mutate System Settings via API (enforce real authz with x-test-security)
    await primeCsrfHeaders(page, { requireRealAuth: true });
    const mutationRes = await page.request.put("/api/settings/cache", {
      headers: {
        "x-test-security": "true",
        "x-test-secret": "",
      },
      data: {
        CACHE_TTL_SCHEMA: 999,
      },
    });
    expect(
      mutationRes.status(),
      `Editor PUT /api/settings/cache must return 403, got ${mutationRes.status()}`,
    ).toBe(403);
  });

  test("5. Extensions management: tabs render cleanly and live plugin toggle persists across reload", async ({
    page,
  }) => {
    // Mock external marketplace network boundary so zero-error guard remains clean offline
    await page.route("**/api/marketplace**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: {
            items: [
              {
                id: "e2e-verified-extension",
                name: "Verified Extension",
                description: "Deterministic marketplace fixture",
                version: "1.0.0",
                author: "SveltyCMS",
                type: "plugin",
                license: "free",
                price: 0,
                downloads: 10,
              },
            ],
            remoteAvailable: false,
            source: "local",
          },
        }),
      });
    });

    await openExtensions(page);

    // Verify all three tabs render cleanly
    await expect(page.getByTestId("extensions-tabs")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("extensions-tab-widgets")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-plugins")).toBeVisible();
    await expect(page.getByTestId("extensions-tab-marketplace")).toBeVisible();

    // 1. Widgets tab
    await page.getByTestId("extensions-tab-widgets").click();
    await expect(page.getByTestId("extensions-panel-widgets")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("widget-grid")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });

    // 2. Marketplace tab
    await page.getByTestId("extensions-tab-marketplace").click();
    await expect(page.getByTestId("marketplace-catalog")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("marketplace-card-e2e-verified-extension")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });

    // 3. Plugins tab + live toggle persistence
    await page.getByTestId("extensions-tab-plugins").click();
    await expect(page.getByTestId("extensions-panel-plugins")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(page.getByTestId("plugins-grid")).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });

    // Pick redirect-manager or sitemap if installed, otherwise first available plugin toggle
    const preferredNames = ["redirect-manager", "sitemap"];
    let targetPluginName = "";
    for (const candidateName of preferredNames) {
      if ((await page.getByTestId(`plugin-toggle-${candidateName}`).count()) > 0) {
        targetPluginName = candidateName;
        break;
      }
    }
    if (!targetPluginName) {
      const firstCard = page.locator("[data-plugin-id]").first();
      await expect(firstCard).toBeVisible({ timeout: ACTION_TIMEOUT });
      targetPluginName = (await firstCard.getAttribute("data-plugin-id")) ?? "";
    }
    expect(targetPluginName.length, "Expected at least one toggleable plugin").toBeGreaterThan(0);

    const toggleSwitch = page.getByTestId(`plugin-toggle-${targetPluginName}`).getByRole("switch");
    await expect(toggleSwitch).toBeVisible({ timeout: ACTION_TIMEOUT });
    const initialChecked = (await toggleSwitch.getAttribute("aria-checked")) ?? "false";
    const expectedToggledChecked = initialChecked === "true" ? "false" : "true";

    try {
      const toggleResponsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/plugins/toggle",
        { timeout: ACTION_TIMEOUT },
      );
      await toggleSwitch.click();
      const toggleRes = await toggleResponsePromise;
      expect(toggleRes.ok(), `Plugin toggle failed: HTTP ${toggleRes.status()}`).toBe(true);
      await expect(toggleSwitch).toHaveAttribute("aria-checked", expectedToggledChecked, {
        timeout: ACTION_TIMEOUT,
      });

      // Reload /config/extensions and assert toggled state persisted
      await openExtensions(page);
      await page.getByTestId("extensions-tab-plugins").click();
      const reloadedSwitch = page
        .getByTestId(`plugin-toggle-${targetPluginName}`)
        .getByRole("switch");
      await expect(reloadedSwitch).toBeVisible({ timeout: ACTION_TIMEOUT });
      await expect(reloadedSwitch).toHaveAttribute("aria-checked", expectedToggledChecked, {
        timeout: ACTION_TIMEOUT,
      });
    } finally {
      await openExtensions(page);
      await page.getByTestId("extensions-tab-plugins").click();
      const restoreSwitch = page
        .getByTestId(`plugin-toggle-${targetPluginName}`)
        .getByRole("switch");
      if (await restoreSwitch.isVisible()) {
        const currentChecked = (await restoreSwitch.getAttribute("aria-checked")) ?? "false";
        if (currentChecked !== initialChecked) {
          const restoreResPromise = page.waitForResponse(
            (res) =>
              res.request().method() === "POST" &&
              new URL(res.url()).pathname === "/api/plugins/toggle",
            { timeout: ACTION_TIMEOUT },
          );
          await restoreSwitch.click();
          const restoreRes = await restoreResPromise;
          expect(restoreRes.ok(), `Plugin restore failed: HTTP ${restoreRes.status()}`).toBe(true);
          await expect(restoreSwitch).toHaveAttribute("aria-checked", initialChecked, {
            timeout: ACTION_TIMEOUT,
          });
        }
      }
    }
  });
});
