/**
 * @file tests/e2e/routes/admin/editor-role-session.spec.ts
 * @description Non-admin editor session restored from the auth-setup storageState.
 *
 * Proves the role matrix is real: the editor session saved by auth-setup.ts can
 * load an editorial surface (/dashboard) and is denied admin-only UI and API
 * (`/config/system-settings`, `GET /api/settings/all`).
 *
 * ### Features:
 * - Consumes `tests/e2e/.auth/editor.json` via `test.use({ storageState })`
 * - Re-authenticates through the testing API only when an earlier DB reset wiped the session
 * - Asserts editor dashboard access, denied admin settings page, and exact 403 API denial
 * - Runs in the existing `Admin & Catch-All` chromium shard (`routes/admin/` grep)
 */

import { join } from "node:path";
import { expect, test, type Page } from "../../fixtures";
import { primeCsrfHeaders } from "../../helpers/api";
import { EDITOR_CREDENTIALS, loginAsEditor, waitForHydration } from "../../helpers/auth";
import { E2E_AUTH_DIR } from "../../harness-paths";

const EDITOR_AUTH_FILE = join(E2E_AUTH_DIR, "editor.json");

test.setTimeout(120_000);

// Consume the editor storageState written by auth.setup.ts instead of the
// chromium project's admin.json default.
test.use({ storageState: EDITOR_AUTH_FILE });

/**
 * Load the editor session from storageState; re-authenticate only when a DB
 * reset (e.g. `resetAndSeedDatabase` in an earlier spec of this shard) wiped the
 * seeded user/session. Mirrors the stale-session recovery in `loginAsAdmin`.
 */
async function ensureEditorSession(page: Page): Promise<void> {
  await page.goto("/dashboard", { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (new URL(page.url()).pathname.startsWith("/login")) {
    console.log(
      "[EditorRoleSession] Stored editor session is stale — re-authenticating via testing API",
    );
    await loginAsEditor(page, "/dashboard", EDITOR_CREDENTIALS);
  }
  await waitForHydration(page);
}

test.describe("Editor role session (auth-setup storageState)", () => {
  test("editor session loads /dashboard and is denied admin-only UI and API", async ({ page }) => {
    await ensureEditorSession(page);

    // 1. Allowed editorial surface
    await expect(page).toHaveURL(/\/dashboard(?:[?#].*)?$/);
    await expect(page.getByTestId("dashboard-main")).toBeVisible({ timeout: 20_000 });

    // 2. Admin-only System Settings page is denied (redirect or 403 view, never the panel)
    await page.goto("/config/system-settings?group=cache", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await expect(async () => {
      const url = page.url();
      const redirectedAway = !url.includes("/config/system-settings");
      const denied = await page
        .getByRole("heading", { level: 1, name: /^(401|403)$/ })
        .or(page.getByText(/insufficient permissions|forbidden|unauthorized|access denied/i))
        .first()
        .isVisible()
        .catch(() => false);
      expect(
        redirectedAway || denied,
        `Editor must not access /config/system-settings (current URL: ${url})`,
      ).toBe(true);
    }).toPass({ timeout: 20_000, intervals: [500, 1_000, 2_000] });
    await expect(page.getByTestId("settings-panel-cache")).toHaveCount(0);

    // 3. Admin-only API is denied under real authorization (not the test-secret bypass)
    await primeCsrfHeaders(page, { requireRealAuth: true });
    const settingsRes = await page.request.get("/api/settings/all", {
      headers: { "x-test-security": "true", "x-test-secret": "" },
    });
    expect(
      settingsRes.status(),
      `Editor GET /api/settings/all must return 403, got ${settingsRes.status()}`,
    ).toBe(403);
  });
});
