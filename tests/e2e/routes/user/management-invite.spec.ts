/**
 * @file tests/e2e/routes/user/management-invite.spec.ts
 * @description Isolated E2E: admin invite token flow (split from management.spec.ts).
 */

import { expect, test } from "../../fixtures";
import { loginAsAdmin, TEST_PASSWORD } from "../../helpers/auth";

test.describe("User Management — Invite Flow", () => {
  test.setTimeout(120_000);

  test("invite user via email token and accept signup", async ({ page, browser }) => {
    await loginAsAdmin(page, "/user");
    if (page.url().includes("/login")) {
      await loginAsAdmin(page, "/user");
    }
    await expect(page).toHaveURL(/\/user/, { timeout: 15_000 });
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByTestId("page-title")).toBeVisible({ timeout: 15_000 });

    // Click the User Management tab to access admin area
    await page.getByRole("tab", { name: /user management/i }).click();

    // Admin area is below the profile cards — wait for it before interacting
    const adminArea = page.getByTestId("user-admin-area");
    await expect(adminArea).toBeVisible({ timeout: 20_000 });
    await adminArea.scrollIntoViewIfNeeded();

    const emailTokenBtn = page.getByTestId("email-registration-token-btn");
    await expect(emailTokenBtn).toBeVisible({ timeout: 15_000 });
    await emailTokenBtn.click();

    // Modal title is "Invite User" (useradmin_invite_user_title, retest m7)
    const tokenDialog = page.getByRole("dialog").filter({ hasText: /token/i }).first();
    await expect(tokenDialog).toBeVisible({ timeout: 15_000 });

    const inviteEmail = `newuser_${Date.now()}@example.com`;
    const emailInput = tokenDialog.locator('input[name="email"]:not([disabled])');
    await expect(emailInput).toBeVisible({ timeout: 10_000 });
    await emailInput.fill(inviteEmail);

    // Prefer "user" role chip when present; default form role is admin which still works for signup
    const roleChip = tokenDialog.getByRole("button", { name: /^user$/i });
    if (await roleChip.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await roleChip.click();
    }

    await tokenDialog.getByRole("button", { name: /send invite|save/i }).click();

    await expect(
      tokenDialog.getByRole("heading", { name: /Invitation Token Created/i }),
    ).toBeVisible({
      timeout: 20_000,
    });

    const inviteLinkInput = tokenDialog.getByRole("textbox", {
      name: /token name|invitation link/i,
    });
    // Fallback: readonly invitation link field
    const inviteInput = (await inviteLinkInput.count())
      ? inviteLinkInput
      : tokenDialog.locator("input[readonly]").first();
    await expect(inviteInput).toHaveValue(/invite_token=/, { timeout: 15_000 });
    const inviteUrl = await inviteInput.inputValue();

    // The project's chromium storageState (admin.json) leaks the ADMIN session into
    // browser.newContext() — the login page redirects authenticated users, so the
    // invite surface can never render. Force an anonymous context.
    const inviteContext = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });
    await inviteContext.addInitScript(() => {
      localStorage.setItem(
        "sveltycms_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false, responded: true }),
      );
    });
    const invitePage = await inviteContext.newPage();
    try {
      await invitePage.goto(inviteUrl, { waitUntil: "domcontentloaded" });
      // Invite URL should land on /login with the token param; if redirected elsewhere, navigate manually
      if (!invitePage.url().includes("/login")) {
        const parsed = new URL(inviteUrl);
        const tokenParam =
          parsed.searchParams.get("invite_token") ?? parsed.searchParams.get("token");
        if (tokenParam) {
          await invitePage.goto(`/login?invite_token=${tokenParam}`, {
            waitUntil: "domcontentloaded",
          });
        }
      }
      const signupForm = invitePage.locator("#signup-form");
      const signUpBtn = invitePage.getByRole("button", { name: /Go to Sign Up/i });
      // Invite links open the Sign Up form directly (retest m7); older builds showed
      // the chooser first. Keep the click as a fallback so the contract survives either.
      await expect(async () => {
        if (!(await signupForm.isVisible().catch(() => false))) {
          await signUpBtn.click({ timeout: 2_000 }).catch(() => {});
        }
        await expect(signupForm).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      await expect(invitePage.locator("#emailsignUp")).toHaveValue(inviteEmail, {
        timeout: 10_000,
      });
      await expect(invitePage.locator('input[type="hidden"][name="token"]')).toHaveValue(/.+/, {
        timeout: 5_000,
      });

      const inviteUsername = `newuser_${Date.now()}`;
      await invitePage.locator("#usernamesignUp").fill(inviteUsername);
      await invitePage.locator("#passwordsignUp").fill(TEST_PASSWORD);
      await invitePage.locator("#confirm_passwordsignUp").fill(TEST_PASSWORD);
      await invitePage.getByRole("button", { name: /accept invitation/i }).click();
      await expect(invitePage).not.toHaveURL(/\/login/, { timeout: 20_000 });
    } finally {
      await inviteContext.close();
    }
  });
});
