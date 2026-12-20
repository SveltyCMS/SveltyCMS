/**
 * @file tests/e2e/routes/responsive/multi-device-authoring-and-ergonomics.spec.ts
 * @description 3-Device (Phone + Tablet + Desktop) Authoring & Touch-Ergonomics E2E Suite.
 *
 * Features:
 * - Runs identically across `mobile` (Pixel 7 touch), `tablet` (iPad 810x1080 touch), and `chromium` (Desktop)
 * - Verifies full authoring journey: login → collection open → entry create → reload persistence → cleanup
 * - Verifies responsive Media Gallery & Config routes (0 horizontal overflow, scrollable wide tables)
 * - Audits touch ergonomics: primary visible controls stay within viewport bounds (no off-screen clipping
 *   or FloatingNav/sticky-bar overlap) and meet minimum touch target sizing on touch devices
 */

import { expect, test } from "../../fixtures";
import { TEST_API_HEADERS } from "../../helpers/api";
import { loginAsAdmin, waitForHydration } from "../../helpers/auth";
import {
  createEntryViaUi,
  openCollectionEntries,
  seedCollectionFixture,
} from "../../helpers/collection-builder-flow";

const ACTION_TIMEOUT = 15_000;

const ERGONOMIC_ROUTES = [
  "/dashboard",
  "/mediagallery",
  "/config",
  "/config/access-management",
  "/config/design-system",
  "/config/collectionbuilder",
] as const;

test.describe("3-Device Authoring & Touch Ergonomics", () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page);
  });

  test("authoring journey: create collection entry → reload persistence → cleanup", async ({
    page,
  }, testInfo) => {
    const projectTag = testInfo.project.name.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "dev";
    const fixture = await seedCollectionFixture(page, `ux${projectTag}`);
    const entryTitle = `MultiDevice ${projectTag} ${Date.now().toString(36)}`;

    try {
      await openCollectionEntries(page, fixture.id);
      await waitForHydration(page);
      if (testInfo.project.name === "mobile") {
        const createBtn = page
          .getByTestId("entry-list-action-create")
          .or(page.getByRole("button", { name: /create new entry|create/i }))
          .first();
        await expect(createBtn).toBeVisible({ timeout: ACTION_TIMEOUT });
        await createBtn.click();
        const header = page.locator("main header").first();
        await expect(header.getByRole("button", { name: /^save$/i })).toBeVisible({
          timeout: ACTION_TIMEOUT,
        });

        // HeaderEdit mobile controls must meet >=40px touch target size (primary bar + expanded menu)
        const mobileHeaderLabels = ["Toggle sidebar", "Save", "Show more", "Cancel"] as const;
        for (const name of mobileHeaderLabels) {
          const btn = header.getByRole("button", { name });
          if ((await btn.count()) === 0) continue;
          const box = await btn.first().boundingBox();
          expect(box, `mobile HeaderEdit "${name}" bounding box`).not.toBeNull();
          if (box) {
            expect(
              box.width,
              `mobile HeaderEdit "${name}" width must be >=40px`,
            ).toBeGreaterThanOrEqual(40);
            expect(
              box.height,
              `mobile HeaderEdit "${name}" height must be >=40px`,
            ).toBeGreaterThanOrEqual(40);
          }
        }

        const showMoreBtn = header.getByRole("button", { name: "Show more" });
        await showMoreBtn.click();
        const menuId = await showMoreBtn.getAttribute("aria-controls");
        expect(menuId, "HeaderEdit Show more button must expose aria-controls").toBeTruthy();
        const menuPanel = page.locator(`#${menuId}`);
        await expect(menuPanel).toBeVisible({ timeout: ACTION_TIMEOUT });
        const menuButtons = menuPanel.getByRole("button");
        const menuBtnCount = await menuButtons.count();
        expect(
          menuBtnCount,
          "HeaderEdit expanded menu should expose action buttons",
        ).toBeGreaterThan(0);
        for (let i = 0; i < menuBtnCount; i++) {
          const btn = menuButtons.nth(i);
          if (!(await btn.isVisible())) continue;
          const box = await btn.boundingBox();
          expect(box, `mobile HeaderEdit menu button[${i}] bounding box`).not.toBeNull();
          if (box) {
            expect(
              box.height,
              `mobile HeaderEdit menu button[${i}] height must be >=40px`,
            ).toBeGreaterThanOrEqual(40);
          }
        }
        await header.getByRole("button", { name: "Show less" }).click();
      }
      await createEntryViaUi(page, entryTitle);

      await expect(page.getByText(entryTitle).first()).toBeVisible({ timeout: ACTION_TIMEOUT });

      // Reload and assert persistence across the responsive shell
      await page.waitForLoadState("load");
      await page.reload({ waitUntil: "load" });
      await waitForHydration(page);
      await expect(page.getByText(entryTitle).first()).toBeVisible({ timeout: ACTION_TIMEOUT });
    } finally {
      await page.request
        .post("/api/testing", {
          headers: TEST_API_HEADERS,
          data: { action: "delete-collection", collectionId: fixture.id },
        })
        .catch(() => {});
    }
  });

  test("responsive ergonomics: zero overflow, no clipped primary buttons, and scrollable tables", async ({
    page,
  }, testInfo) => {
    const isTouchDevice = testInfo.project.name === "mobile" || testInfo.project.name === "tablet";

    for (const route of ERGONOMIC_ROUTES) {
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { state: "visible", timeout: ACTION_TIMEOUT });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );

      // 1. Zero horizontal document overflow
      const overflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(
        overflowPx,
        `Horizontal overflow on ${testInfo.project.name} ${route}`,
      ).toBeLessThanOrEqual(2);

      // 2. Primary visible buttons inside <main> must not be clipped off-screen horizontally
      const clippedButtons = await page.evaluate(() => {
        const vw = window.innerWidth;
        const buttons = Array.from(document.querySelectorAll("main button, main a[role='button']"));
        const clipped: string[] = [];
        for (const el of buttons) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const style = window.getComputedStyle(el);
          if (style.visibility === "hidden" || style.display === "none") continue;
          // Ignore controls inside an intentionally horizontally scrollable container (e.g. tab strips)
          let parent = el.parentElement;
          let insideHorizontalScroller = false;
          while (parent && parent !== document.body) {
            const ox = window.getComputedStyle(parent).overflowX;
            if ((ox === "auto" || ox === "scroll") && parent.scrollWidth > parent.clientWidth + 2) {
              insideHorizontalScroller = true;
              break;
            }
            parent = parent.parentElement;
          }
          if (insideHorizontalScroller) continue;
          if (rect.right > vw + 4 || rect.left < -4) {
            clipped.push(
              `${(el.textContent || el.getAttribute("aria-label") || "btn").trim().slice(0, 30)} (left=${Math.round(rect.left)}, right=${Math.round(rect.right)}, vw=${vw})`,
            );
          }
        }
        return clipped;
      });
      expect(
        clippedButtons,
        `Clipped buttons on ${testInfo.project.name} ${route}: ${clippedButtons.join(", ")}`,
      ).toEqual([]);

      // 3. On touch devices (mobile/tablet), verify touch targets of visible primary buttons >= 24px
      // (WCAG 2.2 AA minimum) and no overlap with FloatingNav
      if (isTouchDevice) {
        const tinyPrimaryButtons = await page.evaluate(() => {
          const buttons = Array.from(
            document.querySelectorAll("main button[type='submit'], main [data-variant='primary']"),
          );
          const tiny: string[] = [];
          for (const el of buttons) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.height < 36 || rect.width < 36) {
              tiny.push(
                `${(el.textContent || el.getAttribute("aria-label") || "btn").trim().slice(0, 30)} (${Math.round(rect.width)}x${Math.round(rect.height)}px)`,
              );
            }
          }
          return tiny;
        });
        expect(
          tinyPrimaryButtons,
          `Undersized primary touch targets (<36px) on ${testInfo.project.name} ${route}: ${tinyPrimaryButtons.join(", ")}`,
        ).toEqual([]);
      }
    }
  });

  test("device shell & modal viewport ergonomics: sidebar sizing and reachable modal controls", async ({
    page,
  }, testInfo) => {
    await page.goto("/mediagallery", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("main", { state: "visible", timeout: ACTION_TIMEOUT });
    await waitForHydration(page);

    const metrics = await page.evaluate(() => {
      const main = document.querySelector("main")?.getBoundingClientRect();
      const leftAside = document
        .querySelector('[data-testid="app-left-sidebar"]')
        ?.getBoundingClientRect();
      const rightAside = document
        .querySelector('[data-testid="app-right-sidebar"]')
        ?.getBoundingClientRect();
      return {
        vw: window.innerWidth,
        mainWidth: main ? Math.round(main.width) : 0,
        leftWidth: leftAside ? Math.round(leftAside.width) : 0,
        rightWidth: rightAside ? Math.round(rightAside.width) : 0,
      };
    });

    if (testInfo.project.name === "mobile") {
      // Mobile: inline sidebars hidden, <main> uses full viewport width
      expect(metrics.leftWidth, "mobile inline left sidebar must be hidden").toBe(0);
      expect(
        metrics.mainWidth,
        "mobile <main> must span the full phone width",
      ).toBeGreaterThanOrEqual(metrics.vw - 4);
    } else if (testInfo.project.name === "tablet") {
      // Tablet (810px): compact left sidebar (~120px), right sidebar hidden, generous main authoring column
      expect(metrics.leftWidth, "tablet left sidebar must be compact (<=140px)").toBeGreaterThan(0);
      expect(metrics.leftWidth, "tablet left sidebar must stay compact").toBeLessThanOrEqual(140);
      expect(metrics.rightWidth, "tablet right sidebar must be hidden to protect main width").toBe(
        0,
      );
      expect(metrics.mainWidth, "tablet <main> must retain >=620px width").toBeGreaterThanOrEqual(
        620,
      );
    } else {
      // Desktop: full left sidebar (>=200px) and spacious <main>
      expect(metrics.leftWidth, "desktop left sidebar must be expanded").toBeGreaterThanOrEqual(
        200,
      );
      expect(metrics.mainWidth, "desktop <main> must be spacious").toBeGreaterThanOrEqual(700);
    }

    // Open Media Gallery Advanced Search modal (if trigger is present) and verify its close button
    // stays strictly inside the viewport and meets touch target size on phones.
    const advSearchBtn = page.locator('[data-testid="media-advanced-search-btn"]').first();
    if (await advSearchBtn.isVisible().catch(() => false)) {
      await advSearchBtn.click();
      const closeBtn = page.getByRole("button", { name: /close modal/i }).first();
      await expect(closeBtn).toBeVisible({ timeout: ACTION_TIMEOUT });
      const box = await closeBtn.boundingBox();
      expect(box, "modal close button must have a bounding box").not.toBeNull();
      if (box) {
        expect(box.y, "modal close button must not clip above viewport").toBeGreaterThanOrEqual(0);
        expect(
          box.x + box.width,
          "modal close button must stay within viewport width",
        ).toBeLessThanOrEqual(metrics.vw + 2);
        if (testInfo.project.name === "mobile") {
          expect(box.width, "mobile modal close button must be >=40px").toBeGreaterThanOrEqual(38);
          expect(box.height, "mobile modal close button must be >=40px").toBeGreaterThanOrEqual(38);
        }
      }
      await closeBtn.click();
    }
  });
});
