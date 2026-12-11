/**
 * @file tests/e2e/routes/config/workflow-enterprise-journey.spec.ts
 * @description End-to-end real-browser Playwright journey proving enterprise workflow
 * governance, multi-user inbox read-state isolation, workflow builder inspector stability,
 * audit-log RBAC, non-admin dashboard quietness (zero 403 polling), and login UX.
 *
 * Features:
 * - U1: Unauthenticated /login renders without cookie-consent overlay
 * - U2 + Audit Logs: Non-admin visits /dashboard with zero 403 responses and gets
 *   denied on /config/audit-logs; Admin renders /config/audit-logs cleanly
 * - A11: /config/workflows renders clickable transition pills and toggles requireComment
 *   in the inspector without runtime errors
 * - A5 + A6 + A7 + C1: Real multi-browser-context journey (Author, Reviewer A, Reviewer B)
 *   verifying role-addressed /inbox deep links, per-user read-state isolation in UI,
 *   rejection feedback in Author's /inbox, and A5 staged-draft promotion to live
 * - A4: cross-user workflow freshness — the already-signed-in Author sees "Published"
 *   in the entry workflow panel after Reviewer A approves, via an in-app inbox link
 *   (no page reload), proving workflow state is not served from a stale per-user cache
 */

import { expect, test } from "../../fixtures";
import { loginAs, loginAsAdmin } from "../../helpers/auth";
import { primeCsrfHeaders, TEST_API_HEADERS } from "../../helpers/api";
import { toggleCheckbox } from "../../helpers/checkbox";
import { dismissCookieBannerIfPresent, waitForAdminShell } from "../../helpers/stable";
import {
  assertNoUnexpectedForbidden,
  assertNoZeroErrors,
  attachZeroErrorGuard,
} from "../../helpers/zero-error-guard";

const COLLECTION = "e2e_wf_enterprise";
const AUTHOR = {
  email: "e2e-author@example.com",
  password: "AuthorPass123!",
  username: "E2eAuthor",
  role: "editor",
};
const REVIEWER_A = {
  email: "e2e-reviewer-a@example.com",
  password: "ReviewerPass123!",
  username: "E2eReviewerA",
  role: "reviewer",
};
const REVIEWER_B = {
  email: "e2e-reviewer-b@example.com",
  password: "ReviewerPass123!",
  username: "E2eReviewerB",
  role: "reviewer",
};

test.use({ storageState: { cookies: [], origins: [] } });

test.describe("Enterprise workflow, inbox & governance browser journey", () => {
  test.setTimeout(180_000);

  test("U1: /login does not display cookie-consent overlay", async ({ page }) => {
    await page.goto("/login", { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page
      .waitForSelector('html[data-hydrated="true"]', { timeout: 10_000 })
      .catch(() => undefined);
    await expect(page.getByRole("dialog", { name: /cookie/i })).toHaveCount(0);
    await expect(page.getByTestId("cookie-consent-banner")).toHaveCount(0);
  });

  test("A11 + Audit Logs: workflow builder transition pills, inspector toggle, and admin audit-logs", async ({
    page,
  }) => {
    await loginAsAdmin(page);
    await dismissCookieBannerIfPresent(page);

    // Admin can open /config/audit-logs cleanly
    const auditRes = await page.goto("/config/audit-logs", {
      waitUntil: "domcontentloaded",
      timeout: 25_000,
    });
    expect(auditRes?.status() ?? 200).toBeLessThan(400);
    await waitForAdminShell(page, 25_000);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/audit/i, {
      timeout: 15_000,
    });

    // Workflow builder clickable transition pill + requireComment toggle (zero crash)
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/config/workflows", { waitUntil: "domcontentloaded", timeout: 25_000 });
    await waitForAdminShell(page, 25_000);
    await expect(page.getByTestId("workflow-builder")).toBeVisible({ timeout: 20_000 });

    const firstTransitionBtn = page.locator('[data-testid^="workflow-transition-select-"]').first();
    await expect(firstTransitionBtn).toBeVisible({ timeout: 15_000 });
    await firstTransitionBtn.click();

    const commentCheckbox = page.getByLabel(/require a written reason for this step/i).first();
    await expect(commentCheckbox).toBeAttached({ timeout: 10_000 });
    await toggleCheckbox(commentCheckbox);
    await toggleCheckbox(commentCheckbox);
    expect(pageErrors, "Workflow builder inspector must not throw runtime errors").toEqual([]);
  });

  test("A5/A6/A7/C1/U2: multi-role Author + Reviewer A + Reviewer B live browser flow", async ({
    browser,
  }) => {
    const adminCtx = await browser.newContext();
    const authorCtx = await browser.newContext();
    const reviewerACtx = await browser.newContext();
    const reviewerBCtx = await browser.newContext();

    const adminPage = await adminCtx.newPage();
    const authorPage = await authorCtx.newPage();
    const reviewerAPage = await reviewerACtx.newPage();
    const reviewerBPage = await reviewerBCtx.newPage();

    let workflowId = "";
    let entryId = "";

    try {
      await loginAsAdmin(adminPage);

      // Seed test collection + 3 role users via /api/testing
      const colRes = await adminPage.request.post("/api/testing", {
        headers: TEST_API_HEADERS,
        data: {
          action: "bulk-create-collections",
          schemas: [
            {
              _id: COLLECTION,
              name: COLLECTION,
              fields: [
                {
                  db_fieldName: "title",
                  label: "Title",
                  widget: { Name: "Input" },
                  type: "string",
                },
              ],
            },
          ],
        },
      });
      expect(colRes.ok(), `seed collection: ${await colRes.text()}`).toBeTruthy();

      let reviewerAId = "";
      for (const user of [AUTHOR, REVIEWER_A, REVIEWER_B]) {
        const res = await adminPage.request.post("/api/testing", {
          headers: TEST_API_HEADERS,
          data: { action: "prepare-test-user", ...user },
        });
        expect(res.ok(), `prepare ${user.email}`).toBeTruthy();
        const body = await res.json();
        if (user.email === REVIEWER_A.email) {
          reviewerAId = String(body?.user?._id ?? "");
        }
      }
      expect(reviewerAId.length).toBeGreaterThan(0);

      // Save gated workflow as admin
      const wfRes = await adminPage.request.post("/api/workflows", {
        data: {
          collectionId: COLLECTION,
          name: "E2E Multi-Role Workflow",
          gatePublication: true,
          states: [
            { id: "draft", label: "Draft", isInitial: true },
            { id: "review", label: "In Review", requiresAssignee: true },
            { id: "published", label: "Published", isFinal: true },
          ],
          transitions: [
            { id: "t-submit", from: "draft", to: "review", label: "Submit" },
            {
              id: "t-reject",
              from: "review",
              to: "draft",
              label: "Send Back",
              requiredRole: ["reviewer"],
              requireComment: true,
            },
            {
              id: "t-publish",
              from: "review",
              to: "published",
              label: "Approve & Publish",
              requiredRole: ["reviewer"],
            },
          ],
        },
      });
      expect(wfRes.ok(), `POST /api/workflows: ${await wfRes.text()}`).toBeTruthy();
      const wfBody = await wfRes.json();
      workflowId = String((wfBody?.data ?? wfBody)?._id ?? "");

      // Log in Author, Reviewer A, Reviewer B in their own real Chromium contexts
      // requireRealAuth keeps the full production RBAC/roles/permMask pipeline active.
      attachZeroErrorGuard(authorPage);
      attachZeroErrorGuard(reviewerAPage);
      attachZeroErrorGuard(reviewerBPage);
      await loginAs(authorPage, AUTHOR.email, AUTHOR.password);
      await primeCsrfHeaders(authorPage, { requireRealAuth: true });
      await loginAs(reviewerAPage, REVIEWER_A.email, REVIEWER_A.password);
      await primeCsrfHeaders(reviewerAPage, { requireRealAuth: true });
      await loginAs(reviewerBPage, REVIEWER_B.email, REVIEWER_B.password);
      await primeCsrfHeaders(reviewerBPage, { requireRealAuth: true });

      // U2: Author visits /dashboard — must not trigger 403 polling loops
      await authorPage.goto("/dashboard", { waitUntil: "load", timeout: 25_000 });
      await waitForAdminShell(authorPage, 20_000);
      await expect(authorPage.getByRole("main")).toBeVisible({ timeout: 10_000 });
      // Wait for post-hydration dashboard bootstrap calls to settle before asserting zero 403s
      await authorPage.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assertNoUnexpectedForbidden(authorPage);

      // Non-admin is denied /config/audit-logs
      await authorPage.goto("/config/audit-logs", {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
      await expect(
        authorPage
          .getByRole("heading", { level: 1, name: /^(401|403)$/ })
          .or(
            authorPage.getByText(/insufficient permissions|forbidden|unauthorized|access denied/i),
          )
          .first(),
      ).toBeVisible({ timeout: 15_000 });

      // Author creates a draft entry and submits it to Review
      const createRes = await authorPage.request.post(`/api/collections/${COLLECTION}`, {
        data: { title: "Browser Live v1", status: "draft" },
      });
      expect(createRes.ok(), `Author create: ${await createRes.text()}`).toBeTruthy();
      const createdBody = await createRes.json();
      const createdRow = createdBody?.data?.data ?? createdBody?.data ?? createdBody;
      entryId = String(createdRow?._id ?? "");
      expect(entryId.length).toBeGreaterThan(0);

      // Ensure workflow instance is enrolled (or enrol on transition) and submit to review
      const submitRes = await authorPage.request.patch("/api/workflows", {
        data: { entryId, collectionId: COLLECTION, targetStateId: "review" },
      });
      expect(submitRes.ok(), `Submit to review: ${await submitRes.text()}`).toBeTruthy();

      // C1 + A7 in real Chromium UI: Both Reviewer A and Reviewer B open /inbox
      await reviewerAPage.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 25_000 });
      await expect(reviewerAPage.getByTestId("inbox-page")).toBeVisible({ timeout: 20_000 });
      await expect(reviewerAPage.getByTestId("inbox-open-entry").first()).toBeVisible({
        timeout: 15_000,
      });

      await reviewerBPage.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 25_000 });
      await expect(reviewerBPage.getByTestId("inbox-page")).toBeVisible({ timeout: 20_000 });
      await expect(reviewerBPage.getByTestId("inbox-unread-count")).not.toHaveText("0 unread");

      // Reviewer A clicks "Mark read" on the role-addressed notification
      const markReadBtn = reviewerAPage.getByRole("button", { name: /^mark read$/i }).first();
      await expect(markReadBtn).toBeVisible({ timeout: 10_000 });
      await markReadBtn.click();
      await expect(reviewerAPage.getByTestId("inbox-unread-count")).toHaveText("0 unread", {
        timeout: 15_000,
      });

      // Reviewer B reloads /inbox -> MUST STILL be unread (C1 per-user read state!)
      await reviewerBPage.reload({ waitUntil: "domcontentloaded" });
      await expect(reviewerBPage.getByTestId("inbox-page")).toBeVisible({ timeout: 15_000 });
      await expect(reviewerBPage.getByTestId("inbox-unread-count")).not.toHaveText("0 unread");

      // F-012 / NEW-02: the reviewer's "Open entry" link must reach a read-only
      // review view (not a 403) and that view must not offer the entry action
      // panel (Save/Clone/Delete/Schedule).
      await reviewerAPage.getByTestId("inbox-open-entry").first().click();
      await expect(reviewerAPage).toHaveURL(/[?&]edit=.*review=true/i, { timeout: 20_000 });
      await expect(reviewerAPage.getByTestId("entry-action-panel")).toHaveCount(0);
      await expect(reviewerAPage.getByRole("button", { name: /^save$/i })).toHaveCount(0);

      // Reviewer A claims and sends back with a comment -> Author sees feedback in /inbox (A6/A7)
      expect(
        (
          await reviewerAPage.request.patch("/api/workflows", {
            data: { entryId, assigneeId: reviewerAId },
          })
        ).ok(),
      ).toBeTruthy();

      expect(
        (
          await reviewerAPage.request.patch("/api/workflows", {
            data: {
              entryId,
              collectionId: COLLECTION,
              targetStateId: "draft",
              comment: "Fix browser headline",
            },
          })
        ).ok(),
      ).toBeTruthy();

      await authorPage.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 25_000 });
      await expect(authorPage.getByTestId("inbox-page")).toBeVisible({ timeout: 15_000 });
      await expect(authorPage.getByText("Fix browser headline")).toBeVisible({ timeout: 15_000 });
      await expect(authorPage.getByTestId("inbox-open-entry").first()).toBeVisible();

      // Resubmit -> Approve & Publish -> Edit live as Author (A5 staging) -> Approve -> Live updates
      expect(
        (
          await authorPage.request.patch("/api/workflows", {
            data: { entryId, collectionId: COLLECTION, targetStateId: "review" },
          })
        ).ok(),
      ).toBeTruthy();
      expect(
        (
          await reviewerAPage.request.patch("/api/workflows", {
            data: { entryId, assigneeId: reviewerAId },
          })
        ).ok(),
      ).toBeTruthy();
      expect(
        (
          await reviewerAPage.request.patch("/api/workflows", {
            data: { entryId, collectionId: COLLECTION, targetStateId: "published" },
          })
        ).ok(),
      ).toBeTruthy();

      // Non-admin edits live entry -> staged draft preserves "Browser Live v1" on live read
      expect(
        (
          await authorPage.request.patch(`/api/collections/${COLLECTION}/${entryId}`, {
            data: { title: "Browser Staged v2" },
          })
        ).ok(),
      ).toBeTruthy();

      const liveStagedCheck = await (
        await authorPage.request.get(`/api/collections/${COLLECTION}/${entryId}`)
      ).json();
      expect((liveStagedCheck?.data?.data ?? liveStagedCheck?.data)?.title).toBe("Browser Live v1");

      // A5 reopen lands directly in the first review stage ("review") — Reviewer A claims & approves -> live promotes to "Browser Staged v2"
      const reopenedRes = await authorPage.request.get(
        `/api/workflows?entryId=${encodeURIComponent(entryId)}&collectionId=${encodeURIComponent(COLLECTION)}`,
      );
      expect(reopenedRes.ok()).toBeTruthy();
      const reopenedBody = await reopenedRes.json();
      expect((reopenedBody?.data ?? reopenedBody)?.currentState).toBe("review");

      const claimPromotedRes = await reviewerAPage.request.patch("/api/workflows", {
        data: { entryId, assigneeId: reviewerAId },
      });
      expect(
        claimPromotedRes.ok(),
        `claim reopened: ${await claimPromotedRes.text()}`,
      ).toBeTruthy();

      const approvePromotedRes = await reviewerAPage.request.patch("/api/workflows", {
        data: { entryId, collectionId: COLLECTION, targetStateId: "published" },
      });
      expect(
        approvePromotedRes.ok(),
        `approve reopened: ${await approvePromotedRes.text()}`,
      ).toBeTruthy();

      const promotedCheck = await (
        await authorPage.request.get(`/api/collections/${COLLECTION}/${entryId}`)
      ).json();
      expect((promotedCheck?.data?.data ?? promotedCheck?.data)?.title).toBe("Browser Staged v2");

      // A4 regression: the Author stayed signed in and already read this workflow
      // before the transition (`reopenedRes` above). Opening the entry from the
      // still-open /inbox is an in-app navigation — not a reload — so a workflow
      // GET served from a stale per-user turbo entry would still say "In Review".
      const authorOpenEntry = authorPage.getByTestId("inbox-open-entry").first();
      await expect(authorOpenEntry).toBeVisible({ timeout: 15_000 });
      await authorOpenEntry.click();
      await expect(authorPage).toHaveURL((url) => url.searchParams.get("edit") === entryId, {
        timeout: 20_000,
      });
      const authorWorkflowPanel = authorPage.getByTestId("workflow-panel");
      await expect(authorWorkflowPanel).toBeVisible({ timeout: 20_000 });
      await expect(authorWorkflowPanel.getByText("Published", { exact: true }).first()).toBeVisible(
        { timeout: 15_000 },
      );

      // Zero runtime/5xx errors across all non-admin browser contexts and no
      // unexpected 403s outside the intentional /config/audit-logs probe.
      assertNoUnexpectedForbidden(authorPage, { allow: [/\/config\/audit-logs\b/] });
      assertNoUnexpectedForbidden(reviewerAPage);
      assertNoUnexpectedForbidden(reviewerBPage);
      assertNoZeroErrors(authorPage);
      assertNoZeroErrors(reviewerAPage);
      assertNoZeroErrors(reviewerBPage);
    } finally {
      if (entryId) {
        await adminPage.request
          .delete(`/api/collections/${COLLECTION}/${entryId}`)
          .catch(() => undefined);
      }
      if (workflowId) {
        await adminPage.request
          .delete(`/api/workflows/${encodeURIComponent(workflowId)}?force=true`)
          .catch(() => undefined);
      }
      await Promise.all([
        adminCtx.close().catch(() => undefined),
        authorCtx.close().catch(() => undefined),
        reviewerACtx.close().catch(() => undefined),
        reviewerBCtx.close().catch(() => undefined),
      ]);
    }
  });
});
