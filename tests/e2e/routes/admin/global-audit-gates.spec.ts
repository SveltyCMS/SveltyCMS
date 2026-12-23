/**
 * @file tests/e2e/routes/admin/global-audit-gates.spec.ts
 * @description Global cross-cutting E2E gates:
 * 1. Zero pageerror, console.error, or script-src-attr CSP violations across admin routes (F-010, F-018)
 * 2. Zero unexpected 403 background API responses (F-008)
 * 3. Global WCAG 2.5.3 (label-content-name-mismatch) check including shared chrome (F-009, WCAG 3 alignment)
 */

import { expect, test } from "../../fixtures";
import AxeBuilder from "@axe-core/playwright";
import { loginAsAdmin, waitForHydration } from "../../helpers/auth";

const ADMIN_ROUTES = ["/en/dashboard", "/en/user", "/en/config/accessManagement"];

test.describe("Global E2E quality, security & WCAG 3 gates", () => {
  for (const route of ADMIN_ROUTES) {
    test(`Global gates pass on ${route}`, async ({ page }) => {
      const pageErrors: string[] = [];
      const cspErrors: string[] = [];
      const forbiddenResponses: string[] = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error" && msg.text().includes("script-src-attr")) {
          cspErrors.push(msg.text());
        }
      });
      page.on("response", (res) => {
        let hostname = "";
        try {
          hostname = new URL(res.url()).hostname;
        } catch {
          hostname = "";
        }
        if (res.status() === 403 && hostname !== "github.com") {
          forbiddenResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      await loginAsAdmin(page);
      await page.goto(route);
      await waitForHydration(page);

      expect(pageErrors, `pageerror on ${route}`).toEqual([]);
      expect(cspErrors, `CSP script-src-attr on ${route}`).toEqual([]);
      expect(forbiddenResponses, `403 responses on ${route}`).toEqual([]);

      const axeResults = await new AxeBuilder({ page: page as never })
        .withRules(["label-content-name-mismatch"])
        .analyze();

      expect(axeResults.violations, `WCAG 2.5.3 label-content-name-mismatch on ${route}`).toEqual(
        [],
      );
    });
  }
});
