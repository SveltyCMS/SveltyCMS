/**
 * @file tests/e2e/helpers/visual.ts
 * @description Shared login-chooser interaction helper used by auth/branding specs.
 *
 * Features:
 * - Reveals the sign-in form from the /login chooser after hydration
 */

import { expect, type Page } from "@playwright/test";
import { runAfterHydration } from "./hydration";
import { dismissCookieConsent } from "./cookie-consent";

/** Open the sign-in form from the login chooser screen.
 *
 * `resetAndSeedDatabase` (called by the spec's `beforeEach`) already seeds the
 * admin user, so `/login` renders the chooser with `hasAdminUser = true`. We
 * clear ALL context cookies first so no leftover session from a prior test
 * causes `/login` to redirect to the dashboard, then click the chooser's
 * "Go to Sign In" icon (stable `signin-icon` testid) to reveal the form.
 */
export async function openLoginSignInForm(page: Page) {
  // 1. Clear ALL cookies so /login renders the chooser, not a redirect.
  await page.context().clearCookies();

  // 2. Navigate to /login.
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await dismissCookieConsent(page);

  const emailField = page.getByTestId("signin-email");
  // Already on the sign-in form (returningUser fast path) — done.
  if (await emailField.isVisible({ timeout: 3_000 }).catch(() => false)) {
    return;
  }

  // 3. Chooser screen — click the "Go to Sign In" icon to reveal the form.
  //    Prefer the stable testid; the element is a div[role="button"] with
  //    aria-label="Go to Sign In", so a role+name locator also resolves to it.
  //    The click must wait for the hydration marker: the icon is SSR-painted,
  //    and an event before Svelte attaches the handler is a silent no-op.
  const signInIcon = page.getByTestId("signin-icon");
  await expect(signInIcon).toBeVisible({ timeout: 15_000 });
  await runAfterHydration(page, () => signInIcon.click({ force: true }), {
    selector: signInIcon,
  });
  await dismissCookieConsent(page);
  await emailField.waitFor({ state: "visible", timeout: 15_000 });
}
