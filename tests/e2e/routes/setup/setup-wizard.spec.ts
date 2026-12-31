/**
 * @file tests/e2e/routes/setup/setup-wizard.spec.ts
 * @description Comprehensive E2E test suite for the SveltyCMS Setup Wizard.
 * Combines full provisioning flow (all DB types), error handling, and navigation tests.
 */
import { expect, test as base, type Locator, type Page } from "../../fixtures";
import { handleDialog } from "../../helpers/setup-wizard";
import { HYDRATION_SELECTOR, runAfterHydration } from "../../helpers/hydration";
import { resetToSetupMode, TEST_API_HEADERS } from "../../helpers/api";
import { CONSENT_VALUE } from "../../helpers/cookie-consent";
import { attachZeroErrorGuard, getZeroErrorContext } from "../../helpers/zero-error-guard";

// --- PAGE OBJECT MODEL ---

class SetupWizardPage {
  constructor(public readonly page: Page) {}

  async goto() {
    await this.page.goto("/setup");
    // Wait for the body element to ensure general DOM content load, improving race condition robustness.
    await this.page.waitForSelector("body", { timeout: 60000 });
    await this.waitForInteractive();
  }

  /**
   * `html[data-hydrated="true"]` is set by the root layout's `onMount`, i.e. after the
   * SSR hydration walk finished — the project's truthful "listeners exist now" signal
   * (see helpers/hydration.ts). An interaction issued before it lands on server-painted
   * HTML and is a silent no-op: a dropped `#db-name` fill or a dropped "Test database
   * connection" click leaves the store's `dbTestPassed` false, so Next stays disabled
   * for its whole 60s budget — the observed flake.
   */
  async waitForInteractive() {
    try {
      await this.page.locator(HYDRATION_SELECTOR).waitFor({ state: "attached", timeout: 30_000 });
    } catch (err) {
      throw new Error(
        `Setup wizard never became interactive (${HYDRATION_SELECTOR} missing after 30000ms) — ` +
          `every interaction before that point is a no-op. Check the trace for a client-side ` +
          `error thrown before the root layout's onMount.`,
        { cause: err },
      );
    }
  }

  async hardReset() {
    try {
      await resetToSetupMode();
    } catch (err: any) {
      console.warn(`[E2E Setup Wizard] Cryptographic hardReset failed: ${err.message}`);
    }
    await this.goto();
  }

  async dismissModals() {
    // 1. Welcome Modal
    const welcomePopup = this.page.locator("#welcome-heading").first();
    if (await welcomePopup.isVisible({ timeout: 3000 }).catch(() => false)) {
      const button = await this.firstVisible([
        this.page.getByRole("button", { name: /get started/i }).first(),
        this.page.getByRole("button", { name: /start/i }).first(),
        this.page.getByRole("button", { name: /continue/i }).first(),
      ]);
      if (button) {
        // force-allow: welcome popup transition overlaps the primary button
        await button.click({ force: true });
        await expect(welcomePopup).toBeHidden({ timeout: 10000 });
      }
    }

    // 2. Cookie Banner
    const cookieBtn = this.page.getByRole("button", { name: /accept all/i }).first();
    if (await cookieBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      // force-allow: cookie banner transition overlaps the accept button
      await cookieBtn.click({ force: true });
    }
  }

  async next() {
    await this.waitForInteractive();
    const nextBtn = this.page.getByLabel("Next", { exact: true }).first();
    try {
      await expect(nextBtn).toBeEnabled({ timeout: 60000 });
    } catch (err) {
      // Next is gated on the wizard's own step validation (`canProceed`), so a timeout
      // means the step is genuinely incomplete — report what the step shows instead of
      // the bare "element is disabled" dump.
      const stepTitle = await this.page
        .locator("#step-content h2")
        .first()
        .innerText()
        .catch(() => "");
      const messages = await this.page
        .locator("#step-content [role='alert']")
        .allInnerTexts()
        .catch(() => []);
      throw new Error(
        `Next never became enabled on step "${stepTitle.trim() || "unknown"}". ` +
          `Step messages: ${messages.join(" | ") || "none"}`,
        { cause: err },
      );
    }
    await nextBtn.click();
    await this.page.waitForLoadState("networkidle").catch(() => {});
  }

  async complete() {
    const finishBtn = await this.firstVisible([
      this.page.getByLabel("Complete", { exact: true }).first(),
      this.page.getByRole("button", { name: /complete/i }).first(),
      this.page.getByRole("button", { name: /finish/i }).first(),
    ]);
    if (!finishBtn) throw new Error("Could not find Complete/Finish button.");
    await expect(finishBtn).toBeEnabled({ timeout: 30000 });

    // Wait for the remote completeSetup call (SvelteKit remote / form action) so we
    // don't race the 500ms client redirect timer with a blind waitForURL.
    const responsePromise = this.page
      .waitForResponse(
        (res) => {
          const u = res.url();
          return (
            u.includes("completeSetup") ||
            u.includes("/setup?/completeSetup") ||
            (u.includes("/setup") && res.request().method() === "POST")
          );
        },
        { timeout: 120_000 },
      )
      .catch(() => null);

    await finishBtn.click();

    const response = await responsePromise;
    if (response && !response.ok()) {
      const body = await response.text().catch(() => "");
      const status =
        typeof response.status === "function" ? response.status() : (response as any).status;
      throw new Error(
        `completeSetup HTTP ${status}: ${body.slice(0, 500)} (still on ${this.page.url()})`,
      );
    }

    // Do not fail on post-redirect destination errors (e.g. collectionbuilder 500).
    // completeSetup HTTP status is the source of truth for wizard success; Step 5
    // then waits for navigation off /setup.
  }

  async handleAnyDbDialog() {
    await handleDialog(
      this.page,
      /database (does not exist|is not empty|not empty|overwrite|create)/i,
      "yes",
    ).catch(() => {});

    const yesButton = this.page
      .locator("button, [role='button']")
      .filter({ hasText: /^(yes|create|continue|overwrite|confirm)$/i })
      .first();

    if (await yesButton.isVisible({ timeout: 5000 }).catch(() => false)) {
      // force-allow: step-2 confirmation overlay
      await yesButton.click({ force: true });
    }
  }

  async testConnection() {
    await this.waitForInteractive();
    await this.dismissModals();
    await this.handleAnyDbDialog();

    const testButton = await this.firstVisible([
      this.page.getByRole("button", { name: /test database connection/i }).first(),
      this.page.getByRole("button", { name: /test connection/i }).first(),
    ]);

    if (testButton) {
      await expect(testButton).toBeEnabled({ timeout: 30000 });
      await testButton.click();
    }
    await this.handleAnyDbDialog();
  }

  private async firstVisible(candidates: Locator[], timeout = 1500): Promise<Locator | null> {
    for (const candidate of candidates) {
      // `isVisible({ timeout })` does NOT wait — Playwright ignores the option and
      // returns immediately, so a probe issued during the SSR→hydration window
      // reported "no such button" and the caller then silently skipped its click.
      try {
        await expect(candidate).toBeVisible({ timeout });
        return candidate;
      } catch {
        // not this candidate — try the next one
      }
    }
    return null;
  }
}

// --- FIXTURE DEFINITION ---

type Fixtures = {
  wizard: SetupWizardPage;
};

const test = base.extend<Fixtures>({
  wizard: async ({ page }, use) => {
    const wizard = new SetupWizardPage(page);
    await page.addInitScript((consent: string) => {
      window.localStorage.clear();
      window.sessionStorage.clear();
      window.sessionStorage.setItem("sveltycms_welcome_modal_shown", "true");
      // The GDPR banner is a modal <dialog>: it mounts after hydration, sits in the
      // top layer and swallows every click behind it (it ate "Reset Data" and
      // "Test database connection" — see the wizard's error-context snapshots).
      // Stamp the product's own consent record — same shape as
      // helpers/cookie-consent.ts — so the banner never mounts at all.
      window.localStorage.setItem("sveltycms_consent", consent);
    }, CONSENT_VALUE);
    await use(wizard);
  },
});

// --- TEST SUITES ---

test.describe("Setup Wizard: Error Handling", () => {
  test("should show error on bad database connection", async ({ wizard, page }) => {
    await wizard.hardReset();
    await wizard.dismissModals();

    await expect(page).toHaveURL(/\/setup/);
    await page.locator("#db-type").selectOption("mariadb");
    await page.locator("#db-host").fill("non-existent-host");
    await page.locator("#db-name").fill("svelty_test");
    await page.locator("#db-user").fill("wrong_user");
    await page.locator("#db-password").fill("wrong_password");

    const testDbButton = page.locator("button", { hasText: /test database/i }).first();
    // `force: true` bypassed actionability and could land before hydration, so the
    // probe never ran and "Next" never became disabled (CI flake). Gate instead.
    await runAfterHydration(page, () => testDbButton.click());

    await expect(page.getByLabel("Next", { exact: true }).first()).toBeDisabled({
      timeout: 15_000,
    });
    await expect(page.getByTestId("setup-blocked-reason")).toContainText(
      "Test the database connection before continuing.",
    );
    // The failed probe must render the error banner — a silently dead Test
    // button (no banner, only a disabled Next) is the bug this guards.
    await expect(page.getByText(/connection failed/i).first()).toBeVisible({
      timeout: 15_000,
    });
  });

  test("should show error on admin user password mismatch", async ({ wizard, page }) => {
    await wizard.hardReset();
    await wizard.dismissModals();

    await page.locator("#db-type").selectOption("sqlite");
    await page.locator("#db-name").fill(`e2e_err_admin_${Date.now()}.db.sqlite`);
    await wizard.testConnection();
    await wizard.next();

    await expect(page.locator("h2", { hasText: /admin/i }).first()).toBeVisible();

    await page.locator("#admin-username").fill("admin");
    await page.locator("#admin-email").fill("admin@example.com");
    await page.locator("#admin-password").fill("Password123!");
    await page.locator("#admin-confirm-password").fill("Mismatch123!");
    await page.locator("#admin-username").focus();
    await expect(page.getByLabel("Next", { exact: true }).first()).toBeDisabled();
  });

  test("should show error on invalid SMTP configuration", async ({ wizard, page }) => {
    test.setTimeout(90_000);
    await wizard.hardReset();
    await wizard.dismissModals();

    await page.locator("#db-type").selectOption("sqlite");
    await page.locator("#db-name").fill(`e2e_err_smtp_${Date.now()}.db.sqlite`);
    await wizard.testConnection();
    await wizard.next();

    await page.locator("#admin-username").fill("admin");
    await page.locator("#admin-email").fill("admin@example.com");
    await page.locator("#admin-password").fill("Password123!");
    await page.locator("#admin-confirm-password").fill("Password123!");
    await wizard.next();

    // Project Blueprint step — accept the default blueprint and continue.
    await wizard.next();

    await page.locator("#site-name").fill("Test Site");
    await page.locator("#media-folder").fill("./mediaFolder");
    await wizard.next();

    await expect(page.locator("h2", { hasText: /email/i }).first()).toBeVisible();

    await page.locator("#smtp-host").fill("smtp.invalid.invalid");
    await page.locator("#smtp-user").fill("admin");
    await page.locator("#smtp-password").fill("Password123!");
    await page.locator("#smtp-from").fill("admin@test.com");

    const testEmailButton = page.getByRole("button", { name: /test .* connection/i }).first();
    await testEmailButton.click();

    // nodemailer's connectionTimeout is 10s and DNS resolution on the invalid
    // host can add latency on slow networks — give the failure toast room to
    // appear (test budget is 90s, so this does not weaken the assertion).
    // Bumped past 30s: the wizard's connection attempt can queue behind the
    // DB-boot on a loaded host (parallel projects share the server).
    await expect(page.getByText(/connection failed/i).first()).toBeVisible({
      timeout: 50_000,
    });
  });
});

test.describe("Setup Wizard: Navigation & State", () => {
  test("Wizard Navigation: Stepper & Breadcrumbs", async ({ wizard, page }) => {
    await wizard.hardReset();
    await wizard.dismissModals();

    await expect(page.getByText("Step 1")).toBeVisible();
    await expect(page.locator("#db-type")).toBeVisible();

    await page.locator("#db-type").selectOption("sqlite");
    await page.locator("#db-name").fill(`e2e_err_nav_${Date.now()}.db.sqlite`);
    await wizard.testConnection();
    await wizard.next();

    await expect(page.getByText("Step 2")).toBeVisible();
    await expect(page.locator("#admin-username")).toBeVisible();

    await wizard.dismissModals();
    // force-allow: wizard step overlay during database selection
    await page.locator('button[aria-label^="Database"]:visible').first().click({ force: true });
    await expect(page.locator("#db-type")).toBeVisible();
  });

  test("Wizard: Reset Data Logic", async ({ wizard, page }) => {
    await wizard.hardReset();
    await wizard.dismissModals();

    await page.locator("#db-host").fill("DIRTY_STATE");

    await wizard.dismissModals();

    // The label comes from paraglide ("Reset Data"); CSS attribute selectors are
    // case-sensitive, so match the accessible name case-insensitively.
    const resetBtn = page.getByRole("button", { name: /reset data/i }).first();
    // force-allow: reset trigger sits under the sticky wizard footer
    await resetBtn.click({ force: true });
    // Portal-rendered confirm dialog has a render gap (see AGENTS.md pitfall #13) — wait
    // for its primary action to be visible, otherwise the reset never runs and the dirty
    // field persists. Scoped to the app's stable testid (ConfirmDialog) so a stray
    // "Confirm"/"Yes" button elsewhere on the page can never be clicked instead.
    const confirmResetBtn = page.getByTestId("modal-confirm").first();
    await expect(confirmResetBtn).toBeVisible({ timeout: 10_000 });
    await confirmResetBtn.click();

    await expect(page.locator("#db-host")).not.toHaveValue("DIRTY_STATE", {
      timeout: 10000,
    });
  });
});

// Regression: the wizard threw an uncaught `effect_orphan` on EVERY visit.
// `setupStore.setupPersistence()` was armed from the page's `onMount` continuation
// (after `await applyScaffoldHints()`), where no effect root is active, so its bare
// `$effect(...)` threw before it could register: the persistence writer never
// installed and the exception escaped as a pageerror that no DOM assertion sees.
// The product's own hydration marker proves the page is live; the collector proves
// nothing threw while it became live.
test.describe("Setup Wizard: Uncaught Error Contract", () => {
  test("mounting the wizard raises no uncaught client error (effect_orphan regression)", async ({
    wizard,
    page,
  }) => {
    attachZeroErrorGuard(page);

    await wizard.hardReset();
    await wizard.waitForInteractive();

    // The persistence effect is armed from an async continuation of `onMount` (it
    // awaits the setup-hints request), so the DOM is complete before the throw. Wait
    // for the page to go quiet, then for the next render frame so the continuation and
    // Svelte's effect flush have run instead of asserting on a selector that passes
    // either way.
    await page.waitForLoadState("networkidle");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );

    const { pageErrors, consoleErrors } = getZeroErrorContext(page);
    expect(pageErrors, `uncaught browser errors on /setup:\n${pageErrors.join("\n\n")}`).toEqual(
      [],
    );
    // Uncaught exceptions also land in console.error. The collector is not asserted
    // wholesale because the run injects `extraHTTPHeaders` (x-test-mode) into every
    // request, including the icon CDN, whose CORS rejections are harness noise.
    // What must never appear is a Svelte runtime error — that is this bug's class.
    const svelteRuntimeErrors = consoleErrors.filter((entry) =>
      /Svelte error|effect_orphan|svelte\.dev\/e\//.test(entry),
    );
    expect(
      svelteRuntimeErrors,
      `Svelte runtime errors on /setup:\n${svelteRuntimeErrors.join("\n\n")}`,
    ).toEqual([]);
  });
});

test.describe("Setup Wizard: Pre-Seeded Fast Path", () => {
  test("should leave setup after API-seeded ready state", async ({ page }) => {
    test.setTimeout(60_000);

    // Seed the ready state via the testing API (writes config + seeds admin).
    // handleSystemState redirects /setup → /login once setup is COMPLETE.
    const res = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "reset-to-state",
        state: "ready",
        email: "admin@example.com",
        password: "Password123!",
      },
    });
    if (!res.ok()) {
      throw new Error(`Seed ready state failed (${res.status()}): ${await res.text()}`);
    }
    const body = await res.json().catch(() => ({}));
    if (body.success === false) {
      throw new Error(`Seed ready state unsuccessful: ${JSON.stringify(body).slice(0, 300)}`);
    }

    // A request to /setup must be bounced to /login — never render the wizard.
    await page.goto("/setup", { waitUntil: "domcontentloaded" });
    // Wide window: on shared runners the first SSR request after a reset may
    // re-boot the DB (reset-to-state drops the store) before the redirect.
    await page.waitForURL((url) => !url.pathname.startsWith("/setup"), {
      timeout: 30_000,
    });
    await expect(page).not.toHaveURL(/\/setup/);
    await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
  });
});

test.describe("Setup Wizard: Full Provisioning Flow", () => {
  const DB_TYPES = process.env.DB_TYPE
    ? [process.env.DB_TYPE as "sqlite" | "mongodb" | "postgresql" | "mariadb"]
    : (["sqlite"] as const);

  for (const dbType of DB_TYPES) {
    test(`Wizard Flow: ${dbType.toUpperCase()}`, async ({ wizard, page }) => {
      test.setTimeout(240_000);

      await test.step("Step 0: Clean Reset (API-seeded)", async () => {
        await resetToSetupMode();
        await page.goto("/setup");
        await page.waitForSelector("body", { timeout: 60000 });
        await wizard.waitForInteractive();
        await wizard.dismissModals();
      });

      await test.step("Step 1: Database Configuration", async () => {
        console.log(`[${dbType}] Configuring database...`);
        await page.locator("#db-type").selectOption(dbType);

        if (dbType === "sqlite") {
          // Use the same DB name CI / auth-setup expect (process.env.DB_NAME overrides
          // private.ts at runtime). A timestamped name writes private.ts to a different
          // file while chromium shards still open e2e_auth_test → first-user mode forever.
          const sqliteName = process.env.DB_NAME || process.env.E2E_SQLITE_DB || "e2e_auth_test";
          await page.locator("#db-name").fill(sqliteName);
        } else {
          const ports = {
            mongodb: "27017",
            postgresql: "5432",
            mariadb: "3306",
          };
          const host = process.env.DB_HOST || "localhost";
          const port = process.env.DB_PORT || ports[dbType as keyof typeof ports];
          const name = process.env.DB_NAME || `sveltycms_e2e_${dbType}`;
          const user = process.env.DB_USER || "test";
          const password = process.env.DB_PASSWORD || "test";

          await page.locator("#db-host").fill(host);
          await page.locator("#db-port").fill(port);
          await page.locator("#db-name").fill(name);
          await page.locator("#db-user").fill(user);
          await page.locator("#db-password").fill(password);
        }

        await wizard.testConnection();
        await wizard.next();
      });

      await test.step("Step 2: Administrator Account", async () => {
        console.log(`[${dbType}] Creating admin user...`);
        // Match ADMIN_CREDENTIALS / auth-setup so chromium storageState can log in.
        const adminEmail = process.env.ADMIN_EMAIL || "admin@example.com";
        const adminPassword =
          process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || "Password123!";
        await page.locator("#admin-username").fill("admin");
        await page.locator("#admin-email").fill(adminEmail);
        await page.locator("#admin-password").fill(adminPassword);
        await page.locator("#admin-confirm-password").fill("Wrong123!");
        await page.locator("#admin-username").focus();
        await expect(page.getByLabel("Next", { exact: true }).first()).toBeDisabled();

        await page.locator("#admin-confirm-password").fill(adminPassword);
        await wizard.next();
      });

      await test.step("Step 3: Project Blueprint", async () => {
        console.log(`[${dbType}] Selecting blueprint...`);
        const websitePreset = page.getByRole("option", { name: /website starter/i }).first();
        if (await websitePreset.isVisible({ timeout: 5000 }).catch(() => false)) {
          await websitePreset.click();
        }
        await wizard.next();
      });

      await test.step("Step 4: System Settings", async () => {
        console.log(`[${dbType}] Configuring system...`);
        await page.locator("#site-name").fill(`SveltyCMS ${dbType.toUpperCase()}`);
        await page.locator("#media-folder").fill(`./mediaFolder_${dbType}`);
        await wizard.next();
      });

      await test.step("Step 5: Email Configuration (Skip)", async () => {
        console.log(`[${dbType}] Skipping email...`);
        await wizard.next();
      });

      await test.step("Step 6: Review & Finalize", async () => {
        console.log(`[${dbType}] Finalizing...`);
        await wizard.complete();

        // Success criterion for e2e-prep: leave the multi-step wizard.
        // Post-setup destination may be /login, a collection route, or a config page
        // that is still warming (500) — that is out of scope for wizard provisioning.
        try {
          await page.waitForURL((url) => !url.pathname.startsWith("/setup"), {
            timeout: 180_000,
            waitUntil: "commit",
          });
        } catch (err) {
          const url = page.url();
          const bodyText = await page
            .locator("body")
            .innerText()
            .catch(() => "");
          throw new Error(
            `Setup finalize did not leave /setup. url=${url} body=${bodyText.slice(0, 800)} ` +
              `cause=${err instanceof Error ? err.message : String(err)}`,
          );
        }
        await expect(page).not.toHaveURL(/\/setup(\/|$|\?)/);
      });

      console.log(`✅ ${dbType.toUpperCase()} Wizard flow completed.`);
    });
  }
});
