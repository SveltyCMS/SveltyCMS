/**
 * @file tests/e2e/routes/admin/production-delivery-migration.spec.ts
 * @description Real-data E2E suite for Production Delivery, Media Manipulation,
 * Content Migration Round-Trip, GraphQL/REST Parity, and Live Preview Handshake.
 *
 * ### Features:
 * - MediaGallery upload + Image Editor 90° rotation + HTTP binary delivery & sharp pixel verification
 * - Full Content Transfer Smart Export ↔ Smart Import round-trip with checksum verification & idempotency
 * - REST API + GraphQL delivery parity and unauthenticated/draft isolation enforcement
 * - Live Preview strict authorization + bidirectional iframe handshake (`Status: Synced`) + guest SSR verification
 */

import sharp from "sharp";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import {
  TEST_API_HEADERS,
  enablePlugin,
  ensureAuthenticated,
  primeCsrfHeaders,
  setTestSetting,
} from "../../helpers/api";
import { loginAsAdmin, waitForHydration } from "../../helpers/auth";
import { dismissCookieConsent, seedCookieConsent } from "../../helpers/cookie-consent";
import { deleteMediaRow, openMediaCardAction } from "../../helpers/media";
import { assertNoZeroErrors, attachZeroErrorGuard } from "../../helpers/zero-error-guard";

const ACTION_TIMEOUT = 25_000;
const SITE_NAME = "E2E Site";

interface MediaRecord {
  _id?: string;
  url?: string;
  path?: string;
  filename?: string;
  versions?: unknown[];
  metadata?: { versions?: unknown[] };
}

interface ContentPackageManifest {
  schemaVersion: number;
  operationType: string;
  resources: Record<string, number>;
  checksums: Record<string, string>;
}

interface ContentPackage {
  manifest: ContentPackageManifest;
  collections: Record<string, string>;
  relationMap: Record<string, Record<string, string>>;
  mediaMap: Record<string, { url: string; alt?: string; mimeType?: string }>;
  checksums: Record<string, string>;
}

interface SeedEntryInput {
  title: string;
  summary: string;
  slug: string;
  status: "publish" | "draft";
}

interface CollectionEntryRecord {
  _id?: string;
  title?: string;
  summary?: string;
  slug?: string;
  status?: string;
}

/** Generate a content-unique PNG buffer using CSPRNG pixels (avoids upload content-hash dedupe). */
async function createUniquePngBuffer(width: number, height: number): Promise<Buffer> {
  const bytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(bytes);
  const r = (bytes[0]! % 200) + 20;
  const g = (bytes[1]! % 200) + 20;
  const b = (bytes[2]! % 200) + 20;
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r, g, b },
    },
  })
    .png()
    .toBuffer();
}

/** Convert a collection ID/name to the GraphQL query field name (`createCleanTypeName` contract). */
function toGraphQLTypeName(collectionId: string): string {
  const cleanName = collectionId
    .split(/[^a-zA-Z0-9]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
  return /^[0-9]/.test(cleanName) ? `_${cleanName}` : cleanName;
}

/** Provision a real test collection via `/api/testing` with title, summary, and slug fields. */
async function createTestCollection(page: Page, prefix: string): Promise<string> {
  const collectionId = `${prefix}_${Date.now().toString(36)}`;
  const res = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data: {
      action: "create-collection",
      schema: {
        _id: collectionId,
        name: collectionId,
        path: `/collection/${collectionId}`,
        fields: [
          { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
          {
            db_fieldName: "summary",
            label: "Summary",
            widget: { Name: "Input" },
            type: "string",
          },
          { db_fieldName: "slug", label: "Slug", widget: { Name: "Input" }, type: "string" },
        ],
      },
    },
  });
  expect(res.ok(), `create-collection (${collectionId}) failed: HTTP ${res.status()}`).toBe(true);
  return collectionId;
}

/** Insert a single real entry into a test collection via `/api/testing`. */
async function insertTestEntry(
  page: Page,
  collectionId: string,
  entry: SeedEntryInput,
): Promise<void> {
  const res = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data: {
      action: "insert",
      collectionId,
      data: entry,
    },
  });
  expect(res.ok(), `insert into ${collectionId} failed: HTTP ${res.status()}`).toBe(true);
}

/** Delete all entries from a test collection via real REST DELETE (and testing fallback). */
async function clearTestCollection(page: Page, collectionId: string): Promise<void> {
  try {
    const entries = await fetchCollectionEntries(page, collectionId);
    for (const entry of entries) {
      const id = entry._id;
      if (!id) continue;
      const delRes = await page.request.delete(
        `/api/collections/${encodeURIComponent(collectionId)}/${encodeURIComponent(id)}?force=true`,
      );
      if (!delRes.ok()) {
        await page.request.post("/api/testing", {
          headers: TEST_API_HEADERS,
          data: { action: "delete", collectionId, entryId: id },
        });
      }
    }
  } catch (err) {
    // catch-allow: best-effort cleanup when test context may already be closing
    console.debug(`clearTestCollection(${collectionId}) cleanup skipped:`, err);
  }
}

/** Fetch all entries in a collection via REST with cache bypass. */
async function fetchCollectionEntries(
  page: Page,
  collectionId: string,
): Promise<CollectionEntryRecord[]> {
  const res = await page.request.get(
    `/api/collections/${encodeURIComponent(collectionId)}?bypassCache=true`,
  );
  expect(res.ok(), `GET /api/collections/${collectionId} failed: HTTP ${res.status()}`).toBe(true);
  const body = (await res.json()) as {
    data?: CollectionEntryRecord[] | { items?: CollectionEntryRecord[] };
  };
  if (Array.isArray(body.data)) return body.data;
  if (body.data && Array.isArray(body.data.items)) return body.data.items;
  return [];
}

/**
 * Create an isolated unauthenticated browser context pinned to the same worker DB.
 * When `enforceRealAuth` is true, omits `x-test-secret` and sets `x-test-security: true`
 * so the server enforces real fail-closed RBAC/auth checks.
 */
async function createGuestContext(
  browser: Browser,
  options: { enforceRealAuth?: boolean } = {},
): Promise<BrowserContext> {
  const workerIndex = process.env.TEST_WORKER_INDEX || "0";
  const extraHTTPHeaders: Record<string, string> = options.enforceRealAuth
    ? {
        "x-test-mode": "true",
        "x-test-worker-index": workerIndex,
        "x-test-security": "true",
      }
    : { ...TEST_API_HEADERS };

  return browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders,
  });
}

test.describe("Production Delivery, Media & Migration E2E", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test("MediaGallery + Image Editor persists rotated pixels and serves valid image over HTTP", async ({
    page,
  }) => {
    attachZeroErrorGuard(page);
    const createdMediaIds = new Set<string>();

    try {
      await seedCookieConsent(page);
      await loginAsAdmin(page);
      await page.goto("/mediagallery", { waitUntil: "domcontentloaded", timeout: 30_000 });
      await expect(
        page
          .getByTestId("admin-page-title")
          .or(page.getByTestId("media-gallery-toolbar"))
          .or(page.getByTestId("media-gallery-content"))
          .or(page.getByRole("heading", { name: /media/i }))
          .first(),
      ).toBeVisible({ timeout: 30_000 });
      await waitForHydration(page);
      await dismissCookieConsent(page);

      const uploadInput = page.getByTestId("media-upload-input");
      await expect(uploadInput).toBeAttached({ timeout: 10_000 });

      const filename = `e2e-prod-edit-${Date.now().toString(36)}.png`;
      const originalBuffer = await createUniquePngBuffer(800, 600);
      await uploadInput.setInputFiles({
        name: filename,
        mimeType: "image/png",
        buffer: originalBuffer,
      });

      const cell = page.getByRole("gridcell").filter({ hasText: filename }).first();
      await expect(cell).toBeVisible({ timeout: ACTION_TIMEOUT });
      await cell.scrollIntoViewIfNeeded();

      const originalId = await cell.getAttribute("data-media-id");
      expect(originalId, "uploaded 800x600 PNG must expose a data-media-id").toBeTruthy();
      createdMediaIds.add(originalId!);

      await openMediaCardAction(
        cell,
        page,
        /^edit$/i,
        cell
          .getByTestId("media-edit-button")
          .or(cell.getByRole("button", { name: /edit/i }))
          .first(),
      );

      const dialog = page.getByRole("dialog", { name: /image editor/i });
      await expect(dialog).toBeVisible({ timeout: ACTION_TIMEOUT });
      await expect(dialog.getByText("Loading editor...")).toBeHidden({ timeout: 60_000 });
      await expect(
        dialog
          .getByRole("toolbar")
          .or(dialog.getByRole("tablist"))
          .or(dialog.getByRole("tab"))
          .first(),
      ).toBeVisible({ timeout: ACTION_TIMEOUT });

      // Activate Rotate tool and apply a real 90° clockwise rotation (800x600 → 600x800).
      const rotateTab = dialog.getByRole("tab", { name: /^rotate/i });
      await expect(rotateTab).toBeVisible({ timeout: ACTION_TIMEOUT });
      await rotateTab.click();
      await expect(rotateTab).toHaveAttribute("aria-selected", "true");

      const rotateRightBtn = dialog.getByRole("button", { name: /rotate right 90°/i });
      await expect(rotateRightBtn).toBeVisible({ timeout: ACTION_TIMEOUT });
      await rotateRightBtn.click();

      const manipulateResponsePromise = page.waitForResponse(
        (res) => res.request().method() === "POST" && /\/api\/media\/manipulate\//.test(res.url()),
        { timeout: 45_000 },
      );

      const saveBtn = dialog.getByRole("button", { name: /save edited image/i });
      await expect(saveBtn).toBeVisible({ timeout: ACTION_TIMEOUT });
      await saveBtn.click();

      const manipulateRes = await manipulateResponsePromise;
      expect(
        manipulateRes.ok(),
        `POST /api/media/manipulate failed: HTTP ${manipulateRes.status()}`,
      ).toBe(true);

      const manipulateJson = (await manipulateRes.json()) as {
        success?: boolean;
        data?: MediaRecord;
      };
      expect(manipulateJson.success).toBe(true);
      const savedAsset = manipulateJson.data;
      expect(savedAsset?._id, "manipulate response must return saved asset _id").toBeTruthy();
      expect(
        savedAsset?.versions ?? savedAsset?.metadata?.versions ?? [],
        "in-place edit must not retain a version snapshot of the uncropped original",
      ).toHaveLength(0);
      createdMediaIds.add(String(savedAsset!._id));

      await expect(page.getByText(/image processed and saved/i)).toBeVisible({
        timeout: ACTION_TIMEOUT,
      });

      // Verify actual HTTP binary delivery and real rotated dimensions via sharp.
      const deliveryUrl =
        savedAsset?.url ||
        (savedAsset?.path
          ? savedAsset.path.startsWith("/")
            ? savedAsset.path
            : `/files/${savedAsset.path}`
          : `/api/media/${encodeURIComponent(String(savedAsset!._id))}`);

      const deliveredRes = await page.request.get(deliveryUrl);
      expect(deliveredRes.status(), `Saved asset HTTP delivery failed for ${deliveryUrl}`).toBe(
        200,
      );

      const contentType = deliveredRes.headers()["content-type"] ?? "";
      expect(
        contentType,
        `Saved asset must be served with an image/* content-type (got "${contentType}")`,
      ).toMatch(/^image\//i);

      const deliveredBytes = Buffer.from(await deliveredRes.body());
      const metadata = await sharp(deliveredBytes).metadata();
      expect(
        { width: metadata.width, height: metadata.height },
        "90° rotation of 800x600 image must persist 600x800 dimensions",
      ).toEqual({ width: 600, height: 800 });

      assertNoZeroErrors(page);
    } finally {
      for (const id of createdMediaIds) {
        await deleteMediaRow(page, id);
      }
    }
  });

  test("Smart Export ↔ Smart Import migrates existing user data with checksum integrity and idempotency", async ({
    page,
  }) => {
    attachZeroErrorGuard(page);
    await ensureAuthenticated(page);
    await primeCsrfHeaders(page);

    const collectionId = await createTestCollection(page, "e2e_mig");
    const seedEntries: SeedEntryInput[] = [
      {
        title: "Migration Launch Guide",
        summary: "Production cutover checklist with checksum verification",
        slug: "migration-launch-guide",
        status: "publish",
      },
      {
        title: "Release Notes v2",
        summary: "Zero-downtime schema upgrade and delivery improvements",
        slug: "release-notes-v2",
        status: "publish",
      },
      {
        title: "Upcoming Roadmap Draft",
        summary: "Internal Q4 planning draft preserved across export/import",
        slug: "upcoming-roadmap-draft",
        status: "draft",
      },
    ];

    try {
      for (const entry of seedEntries) {
        await insertTestEntry(page, collectionId, entry);
      }

      await expect(async () => {
        const initialEntries = await fetchCollectionEntries(page, collectionId);
        expect(initialEntries).toHaveLength(3);
      }).toPass({ timeout: 15_000, intervals: [500, 1_000, 2_000] });

      // 1. Export pipeline: validate → plan → run
      const exportValidateRes = await page.request.post("/api/content-export/validate", {
        data: { collections: [collectionId] },
      });
      expect(exportValidateRes.ok(), `export/validate HTTP ${exportValidateRes.status()}`).toBe(
        true,
      );
      const exportValidateBody = (await exportValidateRes.json()) as {
        success?: boolean;
        data?: { valid?: boolean; errors?: string[] };
      };
      expect(exportValidateBody.success).toBe(true);
      expect(exportValidateBody.data?.valid).toBe(true);

      const exportPlanRes = await page.request.post("/api/content-export/plan", {
        data: { collections: [collectionId] },
      });
      expect(exportPlanRes.ok(), `export/plan HTTP ${exportPlanRes.status()}`).toBe(true);
      const exportPlanBody = (await exportPlanRes.json()) as {
        success?: boolean;
        data?: { totalEntries?: number };
      };
      expect(exportPlanBody.success).toBe(true);
      expect(exportPlanBody.data?.totalEntries ?? 0).toBeGreaterThanOrEqual(3);

      const exportRunRes = await page.request.post("/api/content-export/run", {
        data: { collections: [collectionId] },
      });
      expect(exportRunRes.ok(), `export/run HTTP ${exportRunRes.status()}`).toBe(true);
      const exportRunBody = (await exportRunRes.json()) as {
        success?: boolean;
        data?: ContentPackage & { jobId?: string };
      };
      expect(exportRunBody.success).toBe(true);

      let exportedPackage: ContentPackage;
      if (exportRunBody.data?.jobId) {
        const downloadRes = await page.request.get(
          `/api/content-export/download/${encodeURIComponent(exportRunBody.data.jobId)}`,
        );
        expect(downloadRes.ok(), `export/download HTTP ${downloadRes.status()}`).toBe(true);
        exportedPackage = (await downloadRes.json()) as ContentPackage;
      } else {
        exportedPackage = exportRunBody.data as ContentPackage;
      }

      expect(exportedPackage.manifest).toBeDefined();
      expect(Object.keys(exportedPackage.collections).length).toBeGreaterThanOrEqual(1);
      expect(Object.keys(exportedPackage.checksums).length).toBeGreaterThanOrEqual(1);

      const exportedCollectionPayload = Object.values(exportedPackage.collections).join("\n");
      expect(exportedCollectionPayload).toContain("Migration Launch Guide");
      expect(exportedCollectionPayload).toContain("Upcoming Roadmap Draft");

      // 2. Wipe all entries from the collection and confirm deletion via REST
      await clearTestCollection(page, collectionId);
      await expect(async () => {
        const remaining = await fetchCollectionEntries(page, collectionId);
        expect(remaining).toHaveLength(0);
      }).toPass({ timeout: 15_000, intervals: [500, 1_000, 2_000] });

      // 3. Import pipeline: validate → plan → apply
      const importValidateRes = await page.request.post("/api/content-import/validate", {
        data: exportedPackage,
      });
      expect(importValidateRes.ok(), `import/validate HTTP ${importValidateRes.status()}`).toBe(
        true,
      );
      const importValidateBody = (await importValidateRes.json()) as {
        success?: boolean;
        data?: { valid?: boolean; checksumsValid?: boolean };
      };
      expect(importValidateBody.success).toBe(true);
      expect(importValidateBody.data?.valid).toBe(true);
      expect(importValidateBody.data?.checksumsValid).toBe(true);

      const importPlanRes = await page.request.post("/api/content-import/plan", {
        data: { ...exportedPackage, duplicateStrategy: "skip" },
      });
      expect(importPlanRes.ok(), `import/plan HTTP ${importPlanRes.status()}`).toBe(true);
      const importPlanBody = (await importPlanRes.json()) as {
        success?: boolean;
        data?: {
          planId?: string;
          summary?: { create?: number; skip?: number; total?: number };
        };
      };
      expect(importPlanBody.success).toBe(true);
      expect(importPlanBody.data?.summary?.create ?? 0).toBeGreaterThanOrEqual(3);
      const firstPlanId = importPlanBody.data?.planId;
      expect(firstPlanId, "import/plan must return a planId").toBeTruthy();

      const importApplyRes = await page.request.post("/api/content-import/apply", {
        data: { planId: firstPlanId },
      });
      expect(importApplyRes.ok(), `import/apply HTTP ${importApplyRes.status()}`).toBe(true);
      const importApplyBody = (await importApplyRes.json()) as {
        success?: boolean;
        data?: { success?: boolean };
      };
      expect(importApplyBody.success).toBe(true);

      // 4. Verify all 3 migrated entries exist with exact field values
      await expect(async () => {
        const restored = await fetchCollectionEntries(page, collectionId);
        expect(restored).toHaveLength(3);
        for (const expected of seedEntries) {
          const match = restored.find((row) => row.slug === expected.slug);
          expect(match, `Missing migrated entry with slug "${expected.slug}"`).toBeDefined();
          expect(match?.title).toBe(expected.title);
          expect(match?.summary).toBe(expected.summary);
          expect(match?.status).toBe(expected.status);
        }
      }).toPass({ timeout: 15_000, intervals: [500, 1_000, 2_000] });

      // 5. Idempotency proof: re-run plan + apply with duplicateStrategy: "skip" → 0 duplicates
      const rerunPlanRes = await page.request.post("/api/content-import/plan", {
        data: { ...exportedPackage, duplicateStrategy: "skip" },
      });
      expect(rerunPlanRes.ok(), `idempotent import/plan HTTP ${rerunPlanRes.status()}`).toBe(true);
      const rerunPlanBody = (await rerunPlanRes.json()) as {
        success?: boolean;
        data?: {
          planId?: string;
          summary?: { create?: number; skip?: number };
        };
      };
      expect(rerunPlanBody.success).toBe(true);
      expect(rerunPlanBody.data?.summary?.create).toBe(0);
      expect(rerunPlanBody.data?.summary?.skip ?? 0).toBeGreaterThanOrEqual(3);
      expect(rerunPlanBody.data?.planId).toBeTruthy();

      const rerunApplyRes = await page.request.post("/api/content-import/apply", {
        data: { planId: rerunPlanBody.data?.planId },
      });
      expect(rerunApplyRes.ok(), `idempotent import/apply HTTP ${rerunApplyRes.status()}`).toBe(
        true,
      );

      const finalEntries = await fetchCollectionEntries(page, collectionId);
      expect(finalEntries, "idempotent skip re-import must create 0 duplicates").toHaveLength(3);

      assertNoZeroErrors(page);
    } finally {
      await clearTestCollection(page, collectionId);
    }
  });

  test("REST API and GraphQL maintain delivery parity and enforce unauthenticated/draft isolation", async ({
    page,
    browser,
  }) => {
    attachZeroErrorGuard(page);
    await ensureAuthenticated(page);
    await primeCsrfHeaders(page);

    const collectionId = await createTestCollection(page, "e2e_delivery");
    const publishedEntry: SeedEntryInput = {
      title: "Public Production Article",
      summary: "Verified parity across REST and GraphQL delivery",
      slug: "public-production-article",
      status: "publish",
    };
    const draftEntry: SeedEntryInput = {
      title: "Confidential Embargo Draft",
      summary: "Internal draft that must never leak unauthenticated",
      slug: "confidential-embargo-draft",
      status: "draft",
    };

    let guestContext: BrowserContext | null = null;

    try {
      await insertTestEntry(page, collectionId, publishedEntry);
      await insertTestEntry(page, collectionId, draftEntry);

      // 1. Authenticated REST delivery check
      let restPublished: CollectionEntryRecord | undefined;
      await expect(async () => {
        const entries = await fetchCollectionEntries(page, collectionId);
        restPublished = entries.find((row) => row.slug === publishedEntry.slug);
        expect(restPublished, "REST must return the published entry").toBeDefined();
      }).toPass({ timeout: 15_000, intervals: [500, 1_000, 2_000] });

      expect(restPublished?.title).toBe(publishedEntry.title);
      expect(restPublished?.summary).toBe(publishedEntry.summary);
      expect(restPublished?.status).toBe("publish");

      // 2. Authenticated GraphQL delivery check (core schema via Yoga + collection query parity)
      const gqlField = toGraphQLTypeName(collectionId);
      const coreGqlRes = await page.request.post("/api/graphql", {
        data: {
          query: `query CoreDelivery {
            users(pagination: { page: 1, limit: 5 }) { _id email }
            mediaImages(pagination: { page: 1, limit: 5 }) { _id url }
          }`,
        },
      });
      expect(coreGqlRes.status(), `Core GraphQL HTTP ${coreGqlRes.status()}`).toBe(200);
      const coreGqlBody = (await coreGqlRes.json()) as {
        data?: { users?: unknown[]; mediaImages?: unknown[] };
        errors?: Array<{ message?: string }>;
      };
      expect(coreGqlBody.errors ?? []).toHaveLength(0);
      expect(Array.isArray(coreGqlBody.data?.users)).toBe(true);
      expect(Array.isArray(coreGqlBody.data?.mediaImages)).toBe(true);

      let gqlBody: {
        data?: { [key: string]: unknown };
        errors?: Array<{ message?: string }>;
      } = {};
      await expect(async () => {
        const gqlRes = await page.request.post("/api/graphql", {
          data: {
            query: `query { ${gqlField} { _id title summary slug status } }`,
          },
        });
        expect(gqlRes.status(), `POST /api/graphql returned HTTP ${gqlRes.status()}`).toBe(200);
        gqlBody = (await gqlRes.json()) as typeof gqlBody;
        expect(
          gqlBody.errors ?? [],
          `GraphQL returned unexpected errors: ${JSON.stringify(gqlBody.errors)}`,
        ).toHaveLength(0);
      }).toPass({ timeout: 15_000, intervals: [300, 700, 1_500] });

      const gqlCollectionRows = (gqlBody.data?.[gqlField] ?? []) as CollectionEntryRecord[];
      const gqlPublished = gqlCollectionRows.find((row) => row.slug === publishedEntry.slug);
      expect(
        gqlPublished,
        `GraphQL field "${gqlField}" must return the published entry`,
      ).toBeDefined();
      expect(gqlPublished?.title).toBe(restPublished?.title);
      expect(gqlPublished?.summary).toBe(restPublished?.summary);

      // 3. Unauthenticated isolation check (clean context with real auth enforcement)
      guestContext = await createGuestContext(browser, { enforceRealAuth: true });

      // Anonymous GraphQL read operations are admitted for published content only;
      // privileged fields must fail resolver authorization (HTTP 200 + GraphQL error,
      // never data). Mutations stay rejected before the resolver runs.
      const unauthGqlRes = await guestContext.request.post("/api/graphql", {
        data: { query: "query { users { _id email } }" },
      });
      expect(
        unauthGqlRes.status(),
        "Anonymous GraphQL read operations are admitted and enforced by the resolver",
      ).toBe(200);
      const unauthGqlBody = (await unauthGqlRes.json()) as {
        data?: { users?: unknown[] | null };
        errors?: Array<{ message?: string }>;
      };
      expect(
        unauthGqlBody.data?.users ?? [],
        "Anonymous users query must not return accounts",
      ).toHaveLength(0);
      expect(
        unauthGqlBody.errors?.length ?? 0,
        "Anonymous users query must be rejected by resolver authorization",
      ).toBeGreaterThan(0);
      expect(JSON.stringify(unauthGqlBody)).not.toMatch(/@example\.com/);

      // Anonymous collection reads are clamped to published entries: drafts never leak.
      const unauthCollectionRes = await guestContext.request.post("/api/graphql", {
        data: { query: `query { ${gqlField} { _id title summary slug status } }` },
      });
      expect(
        unauthCollectionRes.status(),
        `Anonymous collection GraphQL returned HTTP ${unauthCollectionRes.status()}`,
      ).toBe(200);
      const unauthCollectionBody = (await unauthCollectionRes.json()) as {
        data?: { [key: string]: unknown };
        errors?: Array<{ message?: string }>;
      };
      const unauthRows = (unauthCollectionBody.data?.[gqlField] ?? []) as CollectionEntryRecord[];
      expect(
        unauthRows.some((row) => row.slug === publishedEntry.slug),
        "Anonymous GraphQL must expose published entries",
      ).toBe(true);
      expect(
        unauthRows.some((row) => row.slug === draftEntry.slug),
        "Anonymous GraphQL must never expose draft entries",
      ).toBe(false);
      expect(JSON.stringify(unauthCollectionBody)).not.toContain(draftEntry.title);

      const unauthMutationRes = await guestContext.request.post("/api/graphql", {
        data: { query: "mutation { __typename }" },
      });
      expect(
        unauthMutationRes.status(),
        "Unauthenticated GraphQL mutations must stay rejected with 401",
      ).toBe(401);

      const unauthRestRes = await guestContext.request.get(
        `/api/collections/${encodeURIComponent(collectionId)}?bypassCache=true`,
      );
      if (unauthRestRes.status() === 200) {
        const unauthBodyText = await unauthRestRes.text();
        expect(
          unauthBodyText,
          "Unauthenticated REST response must never leak draft title",
        ).not.toContain(draftEntry.title);
        expect(
          unauthBodyText,
          "Unauthenticated REST response must never leak draft summary",
        ).not.toContain(draftEntry.summary);
      } else {
        expect(
          [401, 403],
          `Unauthenticated REST must return 401/403 when gated (got ${unauthRestRes.status()})`,
        ).toContain(unauthRestRes.status());
      }

      assertNoZeroErrors(page);
    } finally {
      if (guestContext) await guestContext.close();
      await clearTestCollection(page, collectionId);
    }
  });

  test("Live Preview completes strict authorization, bidirectional iframe handshake, and guest SSR delivery", async ({
    page,
    browser,
  }) => {
    attachZeroErrorGuard(page);

    // 1. Seed website starter and explicitly enable editable-website plugin
    const seedRes = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: { action: "seed-website-starter", siteName: SITE_NAME },
    });
    expect(seedRes.ok(), `seed-website-starter failed: HTTP ${seedRes.status()}`).toBe(true);
    const seedBody = (await seedRes.json()) as { success?: boolean };
    expect(seedBody.success).toBe(true);

    await enablePlugin(page, "editable-website", true);

    await seedCookieConsent(page);
    await loginAsAdmin(page);
    await dismissCookieConsent(page);
    await primeCsrfHeaders(page);

    // Point Live Preview at the active local preview origin so relative patterns
    // (`/{slug}?lang={lang}`) frame this server rather than default HOST_PROD.
    const activeOrigin = new URL(page.url()).origin;
    await setTestSetting(page, "PREVIEW_BASE_URL", activeOrigin);

    // 2. Strictly assert POST /api/preview/authorize returns 200 with a signed previewUrl.
    //    The authorization hardening signs the row the endpoint loads itself; a
    //    client-supplied entry object is no longer trusted and an unknown id answers
    //    404. Use the page the site-starter seed actually created.
    const pagesEntries = await fetchCollectionEntries(page, "pages");
    const homePage = pagesEntries.find(
      (candidate) =>
        String(candidate.slug ?? "") === "home" || /home/i.test(String(candidate.title ?? "")),
    );
    expect(
      homePage,
      "site-starter seed must provide a 'home' page for the preview assertion",
    ).toBeTruthy();
    const authRes = await page.request.post("/api/preview/authorize", {
      data: {
        schema: { _id: "pages", name: "pages", livePreview: "/{slug}?lang={lang}" },
        entry: { _id: String(homePage!._id), slug: "home", title: "Home" },
        contentLanguage: "en",
      },
    });
    expect(
      authRes.status(),
      `POST /api/preview/authorize must return 200 (got ${authRes.status()})`,
    ).toBe(200);
    const authBody = (await authRes.json()) as {
      previewUrl?: string;
      data?: { previewUrl?: string };
    };
    const signedPreviewUrl = authBody.previewUrl ?? authBody.data?.previewUrl ?? "";
    expect(
      signedPreviewUrl,
      "POST /api/preview/authorize must return a non-empty signed previewUrl",
    ).toBeTruthy();
    expect(signedPreviewUrl).toMatch(/[?&]/);

    // 3. Open /en/collection/pages → Home entry → Live Preview tab → Start Preview → Status: Synced
    const homeRow = page.getByRole("row").filter({ hasText: /home/i }).first();
    await expect(async () => {
      await page.goto("/en/collection/pages", { waitUntil: "domcontentloaded" });
      if (page.url().includes("/login")) {
        await loginAsAdmin(page, "/en/collection/pages");
      }
      await waitForHydration(page);
      await dismissCookieConsent(page);
      await expect(homeRow, "seeded Home entry must be visible in pages collection").toBeVisible({
        timeout: 10_000,
      });
    }).toPass({ timeout: 60_000, intervals: [2_000, 3_000, 5_000] });

    const homeLink = homeRow.getByText(/home/i).first();
    await expect(homeLink).toBeVisible({ timeout: ACTION_TIMEOUT });
    await homeLink.click();

    const livePreviewTab = page.getByRole("tab", { name: /live preview/i });
    await expect(livePreviewTab, "Live Preview tab must render on pages entries").toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await livePreviewTab.click();

    const startPreviewBtn = page.getByRole("button", { name: /start preview/i });
    const previewIframe = page.locator('iframe[title="Live Preview Content"]');

    await expect(startPreviewBtn.or(previewIframe).first()).toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    if (await startPreviewBtn.isVisible()) {
      await startPreviewBtn.click();
    }

    await expect(previewIframe, "Live Preview iframe must attach and render").toBeVisible({
      timeout: ACTION_TIMEOUT,
    });
    await expect(
      page.getByRole("status").filter({ hasText: /status:\s*synced/i }),
      "Live Preview iframe must complete bidirectional handshake (Status: Synced)",
    ).toBeVisible({ timeout: 30_000 });

    // 4. Verify guest homepage `/` SSR renders the published content cleanly
    const guestContext = await createGuestContext(browser);
    try {
      const guestPage = await guestContext.newPage();
      const ssrResponse = await guestPage.goto("/", { waitUntil: "domcontentloaded" });
      expect(ssrResponse?.status(), "Guest homepage / must return HTTP 200").toBe(200);

      const ssrHtml = ssrResponse ? await ssrResponse.text() : "";
      expect(ssrHtml, "SSR HTML must contain the seeded homepage hero").toContain(
        `Welcome to ${SITE_NAME}`,
      );
      expect(ssrHtml, "SSR HTML must not render the no-page fallback").not.toContain(
        "The SvelteKit site starter is active",
      );

      await expect(
        guestPage.getByText(new RegExp(`welcome to ${SITE_NAME}`, "i")).first(),
        "Guest homepage must render published hero copy",
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await guestContext.close();
    }

    assertNoZeroErrors(page);
  });
});
