/**
 * @file tests/kernel/editorial-and-migration-kernel.test.ts
 * @description Zero-mock real-SQLite Kernel Test Suite covering the full editorial lifecycle,
 * multi-tenant / single-tenant isolation invariants, and Drupal `UpdatePathTestBase`-style
 * frozen `v0.16.0` ContentPackage migration regressions.
 *
 * Features:
 * - Full editorial lifecycle: create → autosave draft → live update → optimistic lock 409 →
 *   revision rollback → soft-delete → restore → draft promotion
 * - Strict multi-tenant isolation (`Tenant A` invisible to `Tenant B` across CRUD & drafts)
 * - Single-tenant `tenantId = null` vs `"global"` string non-shadowing regression guard
 * - Frozen `v0.16.0` ContentPackage fixture checksum validation, tamper fail-closed,
 *   and `planImport` → `applyImport` parity across `create`, `skip`, `update`, and `fail`
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKernelHarness, unwrapResult, type KernelHarness } from "./kernel-harness";
import { collectionTableName } from "@src/databases/core/collection-name";
import {
  contentPackageService,
  type ContentPackage,
  type ContentPackageManifest,
} from "@src/services/core/content-package-service";
import {
  reconstructRevisionSnapshot,
  revisionSnapshot,
  type TransactionalRevisionStore,
} from "@src/services/sdk/namespaces/collections/revisions";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { cacheService } from "@src/databases/cache/cache-service";
import { createChecksum } from "@utils/security/checksum";
import { StatusTypes, type Schema } from "@src/content/types";
import type {
  BaseEntity,
  ContentDraft,
  ContentRevision,
  DatabaseId,
  PaginatedResult,
} from "@src/databases/db-interface";

const COLLECTION = "articles";
const TENANT_MAIN = "tenant-editorial-kernel" as DatabaseId;
const TENANT_A = "tenant-alpha" as DatabaseId;
const TENANT_B = "tenant-beta" as DatabaseId;

interface ArticleEntry extends BaseEntity {
  title: string;
  body?: string;
  slug?: string;
  syncId?: string;
  status?: string;
  isDeleted?: boolean;
  metadata?: Record<string, unknown>;
}

function buildArticlesSchema(): Schema {
  return {
    _id: COLLECTION,
    name: COLLECTION,
    slug: COLLECTION,
    revision: true,
    revisionLimit: 50,
    fields: [
      { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "body", label: "Body", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "slug", label: "Slug", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "syncId", label: "Sync ID", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "metadata", label: "Metadata", widget: { Name: "Input" }, type: "object" },
    ],
  } as Schema;
}

/** Guarantees strictly advancing millisecond timestamps for optimistic-lock tests. */
function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds an authentic frozen `v0.16.0` ContentPackage with canonical SHA-256 checksums
 * matching `ContentPackageService.runExport()` / `validateImport()`.
 */
function buildFrozenV016Package(
  entries: ReadonlyArray<Record<string, unknown>>,
  tenantId = "global",
): ContentPackage {
  const ndjson = entries.map((e) => JSON.stringify(e)).join("\n");
  const collections: Record<string, string> = { [COLLECTION]: ndjson };
  const relationMap: Record<string, Record<string, string>> = {};
  const mediaMap: Record<string, { url: string; alt?: string; mimeType?: string }> = {
    "/media/v016-hero.webp": {
      url: "/media/v016-hero.webp",
      alt: "Frozen v0.16.0 hero banner",
      mimeType: "image/webp",
    },
  };

  const manifestWithoutChecksums: Omit<ContentPackageManifest, "checksums"> = {
    schemaVersion: 1,
    operationType: "content-export",
    cmsVersion: "0.16.0",
    adapter: "sqlite",
    tenantId,
    createdAt: "2026-01-15T10:30:00.000Z",
    createdBy: "v016-release-snapshot",
    resources: { [COLLECTION]: entries.length },
  };

  const checksums: Record<string, string> = {
    "manifest.json": createChecksum(manifestWithoutChecksums, "sha256"),
    [`collections/${COLLECTION}.ndjson`]: createChecksum(ndjson, "sha256"),
    "relations/relation-map.json": createChecksum(relationMap, "sha256"),
    "media/media-map.json": createChecksum(mediaMap, "sha256"),
  };

  const manifest: ContentPackageManifest = {
    ...manifestWithoutChecksums,
    checksums,
  };

  return {
    manifest,
    collections,
    relationMap,
    mediaMap,
    checksums,
  };
}

// ============================================================================
// 1. Full Editorial Lifecycle on Real In-Memory SQLite
// ============================================================================

describe("Kernel: Full Editorial Lifecycle (Real :memory: SQLite)", () => {
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildArticlesSchema()],
      tenantId: TENANT_MAIN,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("executes create → autosave draft → live update → optimistic lock 409 → revision rollback → soft-delete → restore", async () => {
    const user = kernel.defaultUser as never;

    // 1. Create live entry
    const v1 = await kernel.createEntry<ArticleEntry>(COLLECTION, {
      title: "Kernel Post v1",
      body: "Initial canonical body",
      slug: "kernel-post",
      status: StatusTypes.publish,
    });
    expect(v1._id).toBeTruthy();
    expect(v1.title).toBe("Kernel Post v1");
    expect(v1.updatedAt).toBeTruthy();
    expect(await kernel.countEntries(COLLECTION)).toBe(1);

    // 2. Autosave draft into `content_drafts` — live row MUST remain untouched
    const draftV1 = unwrapResult<ContentDraft>(
      await kernel.drafts.saveDraft(
        COLLECTION,
        {
          entryId: v1._id,
          data: { title: "Autosaved Draft Title", body: "Work-in-progress autosave" },
        },
        { user, tenantId: TENANT_MAIN },
      ),
      "saveDraft v1",
    );
    expect(draftV1.contentId).toBe(v1._id);
    expect(draftV1.version).toBe(1);

    const draftV2 = unwrapResult<ContentDraft>(
      await kernel.drafts.saveDraft(
        COLLECTION,
        {
          entryId: v1._id,
          data: { title: "Autosaved Draft Title v2", body: "Refined draft copy" },
        },
        { user, tenantId: TENANT_MAIN },
      ),
      "saveDraft v2",
    );
    expect(draftV2.version).toBe(2);

    const liveAfterAutosave = await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id);
    expect(liveAfterAutosave?.title).toBe("Kernel Post v1");
    expect(liveAfterAutosave?.body).toBe("Initial canonical body");

    // 3. Update live entry (records pre-write revision snapshot v1)
    await waitMs(5);
    const v2 = await kernel.updateEntry<ArticleEntry>(COLLECTION, v1._id, {
      title: "Kernel Post v2",
      body: "Updated published body",
    });
    expect(v2.title).toBe("Kernel Post v2");
    expect(v2.updatedAt).not.toBe(v1.updatedAt);

    const historyAfterV2 = unwrapResult<PaginatedResult<ContentRevision>>(
      await kernel.adapter.content.revisions.getHistory(v1._id as DatabaseId, {
        page: 1,
        pageSize: 10,
      }),
      "getHistory after v2",
    );
    expect(historyAfterV2.items).toHaveLength(1);
    expect(
      revisionSnapshot(historyAfterV2.items[0] as unknown as Record<string, unknown>)?.title,
    ).toBe("Kernel Post v1");

    // 4. Optimistic Locking: stale `expectedVersion` (v1.updatedAt) MUST reject with 409 VERSION_CONFLICT
    await expect(
      kernel.updateEntry<ArticleEntry>(
        COLLECTION,
        v1._id,
        { title: "Stale Writer Overwrite" },
        { expectedVersion: v1.updatedAt },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
    });

    const liveAfterConflict = await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id);
    expect(liveAfterConflict?.title).toBe("Kernel Post v2");

    // Fresh `expectedVersion` (v2.updatedAt) MUST succeed and record revision #2
    await waitMs(5);
    const v3 = await kernel.updateEntry<ArticleEntry>(
      COLLECTION,
      v1._id,
      { title: "Kernel Post v3", body: "Third live revision" },
      { expectedVersion: v2.updatedAt },
    );
    expect(v3.title).toBe("Kernel Post v3");

    // 5. Restore prior revision (#1 = v1) — live row reverts AND pre-restore v3 is archived as revision #3
    await waitMs(5);
    const restored = await kernel.collections.restoreRevision(COLLECTION, v1._id, 1, {
      user,
      tenantId: TENANT_MAIN,
    });
    expect(restored.success).toBe(true);

    const liveAfterRestore = await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id);
    expect(liveAfterRestore?.title).toBe("Kernel Post v1");
    expect(liveAfterRestore?.body).toBe("Initial canonical body");

    const revStore = kernel.adapter.content.revisions as unknown as TransactionalRevisionStore;
    const rev3Snapshot = await reconstructRevisionSnapshot(revStore, v1._id as DatabaseId, 3, {
      tenantId: TENANT_MAIN,
    });
    expect(rev3Snapshot?.title).toBe("Kernel Post v3");

    // 6. Soft-delete (`permanent: false` default) → hidden from normal reads, preserved with `isDeleted: true`
    const deleteRes = await kernel.collections.delete(COLLECTION, v1._id, {
      user,
      tenantId: TENANT_MAIN,
    });
    expect(deleteRes.success).toBe(true);
    expect(await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id)).toBeNull();
    expect(await kernel.countEntries(COLLECTION)).toBe(0);

    const rawDeleted = unwrapResult(
      await kernel.adapter.crud.findOne<ArticleEntry>(
        collectionTableName(COLLECTION),
        { _id: v1._id } as never,
        { tenantId: TENANT_MAIN, includeDeleted: true },
      ),
      "findOne includeDeleted",
    );
    expect(rawDeleted).not.toBeNull();
    expect(Boolean(rawDeleted?.isDeleted)).toBe(true);
    expect(rawDeleted?.title).toBe("Kernel Post v1");

    // 7. Restore from soft-delete → full field integrity recovered
    const restoreRes = await kernel.adapter.crud.restore(
      collectionTableName(COLLECTION),
      v1._id as DatabaseId,
      { tenantId: TENANT_MAIN },
    );
    expect(restoreRes.success).toBe(true);
    CollectionsNamespace.evictRequestCache();
    await cacheService.invalidateAll();

    const recovered = await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id);
    expect(recovered).not.toBeNull();
    expect(recovered?.title).toBe("Kernel Post v1");
    expect(recovered?.body).toBe("Initial canonical body");
    expect(Boolean(recovered?.isDeleted)).toBe(false);
    expect(await kernel.countEntries(COLLECTION)).toBe(1);

    // 8. Promote staged draft into live row — commits atomically and cleans up `content_drafts`
    const promoted = unwrapResult(
      await kernel.drafts.promoteDraft(COLLECTION, String(draftV2._id), {
        user,
        tenantId: TENANT_MAIN,
        status: StatusTypes.publish,
      }),
      "promoteDraft",
    ) as unknown as ArticleEntry;
    expect(promoted._id).toBe(v1._id);

    const liveAfterPromote = await kernel.getEntry<ArticleEntry>(COLLECTION, v1._id);
    expect(liveAfterPromote?.title).toBe("Autosaved Draft Title v2");
    expect(liveAfterPromote?.body).toBe("Refined draft copy");

    const remainingDraft = unwrapResult(
      await kernel.drafts.getDraft(COLLECTION, v1._id, { user, tenantId: TENANT_MAIN }),
      "getDraft after promote",
    );
    expect(remainingDraft).toBeNull();
  });
});

// ============================================================================
// 2. Multi-Tenant & Single-Tenant Boundary Kernel Proof
// ============================================================================

describe("Kernel: Multi-Tenant & Single-Tenant Boundary Isolation", () => {
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildArticlesSchema()],
      tenantId: null,
      bindGlobals: true,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("isolates Tenant A writes and drafts completely from Tenant B across findMany, findById, count, and drafts", async () => {
    const user = kernel.defaultUser as never;

    const entryA1 = await kernel.createEntry<ArticleEntry>(
      COLLECTION,
      { title: "Alpha Secret 1", slug: "alpha-1", status: StatusTypes.publish },
      { tenantId: TENANT_A },
    );
    const entryA2 = await kernel.createEntry<ArticleEntry>(
      COLLECTION,
      { title: "Alpha Secret 2", slug: "alpha-2", status: StatusTypes.draft },
      { tenantId: TENANT_A },
    );

    const draftA = unwrapResult<ContentDraft>(
      await kernel.drafts.saveDraft(
        COLLECTION,
        { entryId: entryA1._id, data: { title: "Alpha Staged Draft" } },
        { user, tenantId: TENANT_A },
      ),
      "saveDraft Tenant A",
    );
    expect(draftA.contentId).toBe(entryA1._id);

    // Tenant B must observe zero entries and zero drafts from Tenant A
    const findB = (await kernel.collections.find(COLLECTION, {
      user,
      tenantId: TENANT_B,
      bypassCache: true,
    })) as { success: boolean; data?: ArticleEntry[] };
    expect(findB.success).toBe(true);
    expect(findB.data ?? []).toHaveLength(0);

    expect(
      await kernel.getEntry<ArticleEntry>(COLLECTION, entryA1._id, { tenantId: TENANT_B }),
    ).toBeNull();
    expect(
      await kernel.getEntry<ArticleEntry>(COLLECTION, entryA2._id, { tenantId: TENANT_B }),
    ).toBeNull();
    expect(await kernel.countEntries(COLLECTION, { tenantId: TENANT_B })).toBe(0);

    const draftFromB = unwrapResult(
      await kernel.drafts.getDraft(COLLECTION, entryA1._id, { user, tenantId: TENANT_B }),
      "getDraft Tenant B",
    );
    expect(draftFromB).toBeNull();

    const rawB = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(
        collectionTableName(COLLECTION),
        {} as never,
        { tenantId: TENANT_B },
      ),
      "crud.findMany Tenant B",
    );
    expect(rawB).toHaveLength(0);

    // Tenant B writes its own entry; Tenant A and Tenant B counts remain strictly separated
    const entryB1 = await kernel.createEntry<ArticleEntry>(
      COLLECTION,
      { title: "Beta Public 1", slug: "beta-1", status: StatusTypes.publish },
      { tenantId: TENANT_B },
    );
    expect(await kernel.countEntries(COLLECTION, { tenantId: TENANT_A })).toBe(2);
    expect(await kernel.countEntries(COLLECTION, { tenantId: TENANT_B })).toBe(1);
    expect(
      await kernel.getEntry<ArticleEntry>(COLLECTION, entryB1._id, { tenantId: TENANT_A }),
    ).toBeNull();
  });

  it("never lets single-tenant (tenantId = null) rows be shadowed by literal 'global' tenant rows", async () => {
    const tableName = collectionTableName(COLLECTION);

    // 1. Single-tenant write (tenantId = null) must persist SQL NULL, never "global"
    const singleRow = await kernel.createEntry<ArticleEntry>(
      COLLECTION,
      { title: "Single Tenant Canonical", slug: "single-null-row", status: StatusTypes.publish },
      { tenantId: null },
    );

    const rawNullCheck = (await kernel.adapter.raw.execute(
      `SELECT "_id", "tenantId" FROM "${tableName}" WHERE "_id" = ?`,
      [singleRow._id],
    )) as Array<{ _id: string; tenantId: string | null }>;
    expect(rawNullCheck).toHaveLength(1);
    expect(rawNullCheck[0].tenantId).toBeNull();

    // 2. Insert a rogue row carrying literal string tenantId = "global" (the Smart Import bug pattern)
    const rogueInsert = unwrapResult(
      await kernel.adapter.crud.insert<ArticleEntry>(
        tableName,
        {
          title: "Rogue Global String Row",
          slug: "rogue-global-row",
          status: StatusTypes.publish,
          tenantId: "global",
        } as never,
        { tenantId: "global" as DatabaseId },
      ),
      "insert literal global row",
    );

    // 3. Single-tenant null-scoped queries MUST see the NULL row and NEVER the "global" string row
    const nullScopedRows = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(tableName, {} as never, { tenantId: null }),
      "findMany tenantId=null",
    );
    const nullIds = nullScopedRows.map((r) => r._id);
    expect(nullIds).toContain(singleRow._id);
    expect(nullIds).not.toContain(rogueInsert._id);

    // 4. Conversely, filtering explicitly for literal tenantId = "global" MUST match
    //    only the rogue string row and NEVER the NULL single-tenant row.
    const globalLiteralRows = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(tableName, { tenantId: "global" } as never, {
        tenantId: undefined,
      }),
      "findMany literal tenantId='global' filter",
    );
    const globalIds = globalLiteralRows.map((r) => r._id);
    expect(globalIds).toContain(rogueInsert._id);
    expect(globalIds).not.toContain(singleRow._id);

    // 5. Importing a single-tenant package whose manifest declares tenantId: "global"
    //    MUST normalize writes to tenantId = null (never stamping "global").
    const adminId = "single-tenant-importer" as DatabaseId;
    unwrapResult(
      await kernel.adapter.crud.insert(
        "auth_users",
        {
          _id: adminId,
          email: "importer@svelty.test",
          username: "importer",
          role: "admin",
          isAdmin: true,
          tenantId: null,
        } as never,
        { tenantId: null },
      ),
      "seed single-tenant admin user",
    );

    const pkg = buildFrozenV016Package(
      [
        {
          _id: "smart-import-null-01",
          syncId: "sync-null-guard-01",
          title: "Imported Single-Tenant Entry",
          slug: "imported-single-tenant",
          status: StatusTypes.draft,
        },
      ],
      "global",
    );

    const plan = await contentPackageService.planImport(pkg, {
      duplicateStrategy: "skip",
      userId: String(adminId),
    });
    expect(plan.summary.create).toBe(1);

    const applied = await contentPackageService.applyImport(plan.planId, {
      background: false,
      userId: String(adminId),
    });
    expect(applied.success).toBe(true);

    const importedRaw = (await kernel.adapter.raw.execute(
      `SELECT "_id", "tenantId", "slug" FROM "${tableName}" WHERE "slug" = ?`,
      ["imported-single-tenant"],
    )) as Array<{ _id: string; tenantId: string | null; slug: string }>;
    expect(importedRaw).toHaveLength(1);
    expect(importedRaw[0].tenantId).toBeNull();

    // Confirm the normalized single-tenant row is immediately visible to tenantId: null reads
    const visibleAfterImport = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(tableName, {} as never, { tenantId: null }),
      "findMany tenantId=null after single-tenant import",
    );
    expect(visibleAfterImport.map((r) => r._id)).toContain(importedRaw[0]._id);
  });
});

// ============================================================================
// 3. Frozen Upgrade-Path Fixture Regression (`UpdatePathTestBase` equivalent)
// ============================================================================

describe("Kernel: Frozen v0.16.0 Upgrade-Path Fixture (UpdatePathTestBase parity)", () => {
  let kernel: KernelHarness;
  const adminUserId = "kernel-upgrade-admin" as DatabaseId;

  const frozenV016Entries: ReadonlyArray<Record<string, unknown>> = [
    {
      _id: "legacy-v016-entry-001",
      syncId: "sync-v016-published-01",
      title: "Überraschung — 日本語 & Emoji 🚀",
      body: "Canonical published body from v0.16.0 with nested metadata.",
      slug: "ueberraschung-v016",
      status: StatusTypes.publish,
      metadata: {
        seo: { keywords: ["svelty", "upgrade-path", "日本語"], indexable: true },
        author: { name: "Ada Lovelace", revision: 16 },
      },
    },
    {
      _id: "legacy-v016-entry-002",
      syncId: "sync-v016-draft-02",
      title: "Unpublished Draft From v0.16.0",
      body: "Draft content preserving nested arrays & flags.",
      slug: "draft-v016",
      status: StatusTypes.draft,
      metadata: {
        checklist: [
          { step: "verify", done: true },
          { step: "publish", done: false },
        ],
      },
    },
    {
      _id: "legacy-v016-entry-003",
      title: "Natural-Key Slug Matched Entry",
      body: "Matched by slug when syncId is absent.",
      slug: "legacy-natural-key-guide",
      status: StatusTypes.publish,
      metadata: { legacyVersion: "0.16.0", nested: { deep: { level: 3 } } },
    },
  ];

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildArticlesSchema()],
      tenantId: null,
      bindGlobals: true,
    });

    // Seed real admin user in `:memory:` SQLite so `assertImportPublishAllowed` resolves actor cleanly.
    unwrapResult(
      await kernel.adapter.crud.insert(
        "auth_users",
        {
          _id: adminUserId,
          email: "upgrade-admin@svelty.test",
          username: "upgrade-admin",
          role: "admin",
          isAdmin: true,
          tenantId: null,
        } as never,
        { tenantId: null },
      ),
      "seed upgrade admin user",
    );
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("validates authentic frozen v0.16.0 checksums and fails closed on single-byte tamper", async () => {
    const authentic = buildFrozenV016Package(frozenV016Entries);
    const validRes = await contentPackageService.validateImport(authentic);
    expect(validRes.valid).toBe(true);
    expect(validRes.checksumsValid).toBe(true);
    expect(validRes.versionCompatible).toBe(true);
    expect(validRes.tenantMatch).toBe(true);
    expect(validRes.errors).toHaveLength(0);

    // Single-byte tamper in NDJSON payload MUST fail closed
    const tamperedNdjson: ContentPackage = {
      ...authentic,
      collections: {
        ...authentic.collections,
        [COLLECTION]: authentic.collections[COLLECTION].replace("Lovelace", "LovelacX"),
      },
    };
    const tamperedNdjsonRes = await contentPackageService.validateImport(tamperedNdjson);
    expect(tamperedNdjsonRes.valid).toBe(false);
    expect(tamperedNdjsonRes.checksumsValid).toBe(false);
    await expect(
      contentPackageService.planImport(tamperedNdjson, { userId: String(adminUserId) }),
    ).rejects.toThrow(/Import validation failed/);

    // Single-byte tamper in manifest metadata MUST also fail closed
    const tamperedManifest: ContentPackage = {
      ...authentic,
      manifest: {
        ...authentic.manifest,
        createdBy: "v016-release-snapshoX",
      },
    };
    const tamperedManifestRes = await contentPackageService.validateImport(tamperedManifest);
    expect(tamperedManifestRes.valid).toBe(false);
    expect(tamperedManifestRes.checksumsValid).toBe(false);
  });

  it("executes planImport → applyImport with create, idempotent skip (0 duplicates), update, and fail-on-conflict", async () => {
    const tableName = collectionTableName(COLLECTION);
    const initialPkg = buildFrozenV016Package(frozenV016Entries);

    // 1. CREATE pass on empty database
    const createPlan = await contentPackageService.planImport(initialPkg, {
      duplicateStrategy: "skip",
      userId: String(adminUserId),
    });
    expect(createPlan.summary).toEqual({
      total: 3,
      create: 3,
      update: 0,
      skip: 0,
      conflict: 0,
    });

    const createApplied = await contentPackageService.applyImport(createPlan.planId, {
      background: false,
      userId: String(adminUserId),
    });
    expect(createApplied.success).toBe(true);

    const rowsAfterCreate = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(tableName, {} as never, { tenantId: null }),
      "findMany after create import",
    );
    expect(rowsAfterCreate).toHaveLength(3);

    const unicodeRow = rowsAfterCreate.find((r) => r.syncId === "sync-v016-published-01");
    expect(unicodeRow?.title).toBe("Überraschung — 日本語 & Emoji 🚀");
    expect(unicodeRow?.status).toBe(StatusTypes.publish);
    expect(unicodeRow?.metadata).toEqual({
      seo: { keywords: ["svelty", "upgrade-path", "日本語"], indexable: true },
      author: { name: "Ada Lovelace", revision: 16 },
    });

    const draftRow = rowsAfterCreate.find((r) => r.syncId === "sync-v016-draft-02");
    expect(draftRow?.status).toBe(StatusTypes.draft);
    expect(draftRow?.metadata).toEqual({
      checklist: [
        { step: "verify", done: true },
        { step: "publish", done: false },
      ],
    });

    // 2. SKIP pass (idempotent re-import MUST produce 0 duplicates)
    const skipPlan = await contentPackageService.planImport(initialPkg, {
      duplicateStrategy: "skip",
      userId: String(adminUserId),
    });
    expect(skipPlan.summary).toEqual({
      total: 3,
      create: 0,
      update: 0,
      skip: 3,
      conflict: 0,
    });

    const skipApplied = await contentPackageService.applyImport(skipPlan.planId, {
      background: false,
      userId: String(adminUserId),
    });
    expect(skipApplied.success).toBe(true);
    expect(
      unwrapResult(
        await kernel.adapter.crud.count(tableName, {} as never, { tenantId: null }),
        "count after skip import",
      ),
    ).toBe(3);

    // 3. UPDATE pass (mutates 3 existing entries + introduces 1 new entry → 0 data loss)
    const upgradedEntries: ReadonlyArray<Record<string, unknown>> = [
      {
        ...frozenV016Entries[0],
        body: "Upgraded published body in v0.17.0 migration.",
        metadata: {
          seo: { keywords: ["svelty", "upgrade-path", "日本語", "v017"], indexable: true },
          author: { name: "Ada Lovelace", revision: 17 },
        },
      },
      {
        ...frozenV016Entries[1],
        title: "Promoted Draft From Upgrade",
        status: StatusTypes.publish,
      },
      {
        ...frozenV016Entries[2],
        body: "Updated via natural-key slug matching.",
      },
      {
        _id: "legacy-v016-entry-004",
        syncId: "sync-v017-new-04",
        title: "Brand New Post-Upgrade Entry",
        body: "Inserted alongside 3 updated entries.",
        slug: "brand-new-v017",
        status: StatusTypes.publish,
        metadata: { introducedIn: "0.17.0" },
      },
    ];

    const upgradePkg = buildFrozenV016Package(upgradedEntries);
    const updatePlan = await contentPackageService.planImport(upgradePkg, {
      duplicateStrategy: "update",
      userId: String(adminUserId),
    });
    expect(updatePlan.summary).toEqual({
      total: 4,
      create: 1,
      update: 3,
      skip: 0,
      conflict: 0,
    });

    const updateApplied = await contentPackageService.applyImport(updatePlan.planId, {
      background: false,
      userId: String(adminUserId),
    });
    expect(updateApplied.success).toBe(true);

    const rowsAfterUpdate = unwrapResult(
      await kernel.adapter.crud.findMany<ArticleEntry>(tableName, {} as never, { tenantId: null }),
      "findMany after update import",
    );
    expect(rowsAfterUpdate).toHaveLength(4);

    const updatedUnicode = rowsAfterUpdate.find((r) => r.syncId === "sync-v016-published-01");
    expect(updatedUnicode?.body).toBe("Upgraded published body in v0.17.0 migration.");
    expect((updatedUnicode?.metadata as { author?: { revision?: number } })?.author?.revision).toBe(
      17,
    );

    const updatedNaturalKey = rowsAfterUpdate.find((r) => r.slug === "legacy-natural-key-guide");
    expect(updatedNaturalKey?.body).toBe("Updated via natural-key slug matching.");

    const newlyCreated = rowsAfterUpdate.find((r) => r.syncId === "sync-v017-new-04");
    expect(newlyCreated?.title).toBe("Brand New Post-Upgrade Entry");

    // 4. FAIL strategy halts on duplicate conflicts cleanly
    const conflictPlan = await contentPackageService.planImport(initialPkg, {
      duplicateStrategy: "fail",
      userId: String(adminUserId),
    });
    expect(conflictPlan.summary.conflict).toBe(3);

    const conflictApplied = await contentPackageService.applyImport(conflictPlan.planId, {
      background: false,
      userId: String(adminUserId),
    });
    expect(conflictApplied.success).toBe(false);
    expect(conflictApplied.message).toMatch(/conflict/i);
  });
});
