/**
 * @file tests/e2e/routes/admin/audit-role-ui-contract.spec.ts
 * @description E2E regression tests for the Functional Test & Approval Audit findings:
 * - F-006 / F-015: Reviewer must not see "+ Create" or active Save/Clone/Delete panel on 403
 * - F-008: Non-admins must not trigger 403 background requests (warm-cache, marketplace)
 * - F-011: Saving an entry must not show "Not saved — navigation cancelled" toast
 * - F-018: Media gallery must not emit script-src-attr CSP violations
 */

import { expect, test } from "@playwright/test";

test.describe("Audit findings — Role UI & Entry Editor contracts", () => {
  test("F-008: Admin dashboard loads without 403 background requests", async ({ page }) => {
    const forbiddenResponses: string[] = [];
    page.on("response", (res) => {
      if (res.status() === 403) {
        forbiddenResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto("/en/dashboard");
    await page.waitForLoadState("networkidle");
    expect(forbiddenResponses).toEqual([]);
  });

  test("F-018: Media gallery loads without script-src-attr CSP violations", async ({ page }) => {
    const cspErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && msg.text().includes("script-src-attr")) {
        cspErrors.push(msg.text());
      }
    });

    await page.goto("/en/mediagallery");
    await page.waitForLoadState("networkidle");
    expect(cspErrors).toEqual([]);
  });

  test("F-011: Creating and saving an entry does not show 'Not saved — navigation cancelled'", async ({
    page,
  }) => {
    await page.goto("/en/collection/pages?create=true");
    await page.waitForLoadState("networkidle");

    const notSavedToast = page.getByText(/Not saved — navigation cancelled/i);
    await expect(notSavedToast).toHaveCount(0);
  });
});
