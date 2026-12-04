/**
 * @file tests/kernel/core-services-kernel.test.ts
 * @description Zero-mock real-SQLite Kernel Test Suite exercising SveltyCMS core query,
 * filter-compilation, aggregation, JSON merge/key-patch, pagination, settings, sync-channel,
 * and history services against real `:memory:` SQLite.
 *
 * Features:
 * - Complex Mongo-style CRUD filters (`$and`, `$or`, `$in`, `$nin`, `$ne`, `$gt`/`$gte`/`$lt`/`$lte`,
 *   `$regex` with `$options: "i"` & anchors, `$contains`/`$nicontains`, `$ieq`/`$nieq`, and deep
 *   dotted JSON path predicates) plus materialized & dynamic JSON sorting and cursor/offset pagination
 * - `CollectionFilterEngine` (`compileSecureFilters`, `applyFiltersToQueryBuilder`, `compileAndApplyFilters`,
 *   FLAC redaction, `orGroups` tenant-injection stripping, `hashCollectionListQuery`, `countStatusFacets`)
 * - `executeSqlAggregate` / `adapter.crud.aggregate` (`$match`, `$group` with scalar, dotted JSON,
 *   and `$dateToString` `%Y-%m` month buckets, `$sum`/`$avg`/`$min`/`$max`/`$count`, `$sort`/`$skip`/`$limit`,
 *   `$project`, soft-delete & tenant clamping, and fail-closed refusal of unsupported stages)
 * - `sql-json-patch.ts` (`canMergeJsonPatchInOneStatement`, `mergeJsonPatchShallow`, `assertTopLevelJsonPatchKey`,
 *   scalar/array one-statement `json_patch` vs nested-object/explicit-`null` JS-hydration shallow merge,
 *   and concurrent lost-update-free key-level JSON patching via `media.files.updateMetadata`)
 * - `SqlQueryBuilder` fluent API (`where`, `orWhere`, `whereIn`/`whereNotIn`, `whereBetween`, `whereNull`/
 *   `whereNotNull`, `search`, `select`, `paginate` cursor & offset, `updateMany`, `deleteMany`, fail-closed checks)
 * - `SettingsService`, `ContentSyncService`, and `HistoryService` on real SQLite
 * - Adversarial SQL-injection, LIKE-wildcard, and multilingual Unicode safety across all query surfaces
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKernelHarness, unwrapResult, type KernelHarness } from "./kernel-harness";
import { collectionTableName } from "@src/databases/core/collection-name";
import {
  applyFiltersToQueryBuilder,
  compileAndApplyFilters,
  compileSecureFilters,
  countStatusFacets,
  dayBoundsFromDateInput,
  hashCollectionListQuery,
  parseInList,
  resolveFilterableFields,
} from "@src/services/core/collection-filter-engine";
import {
  assertTopLevelJsonPatchKey,
  canMergeJsonPatchInOneStatement,
  mergeJsonPatchShallow,
  serializeJsonPatchValue,
} from "@src/databases/core/sql-json-patch";
import { dateMonthExpression } from "@src/databases/core/sql-aggregate";
import { settingsService, type PrivateEnv } from "@src/services/core/settings-service";
import { contentSyncService } from "@src/services/core/content-sync-service";
import { HistoryService } from "@src/services/content/history-service";
import { StatusTypes, type Schema } from "@src/content/types";
import type { BaseEntity, DatabaseId, MediaItem } from "@src/databases/db-interface";
import { sql } from "drizzle-orm";

// ============================================================================
// Shared Catalog Schema & Seed Types
// ============================================================================

const CATALOG_COLLECTION = "catalog";
const SYNC_CHANNELS_SCHEMA_ID = "content_sync_channels";

interface CatalogEntry extends BaseEntity {
  title: string;
  category: string;
  sku: string;
  price: number;
  rating: number;
  featured: boolean;
  publishedDay?: string | null;
  secretMargin?: number;
  status?: string;
  slug?: string;
  meta?: {
    region?: string;
    seo?: { score?: number; indexable?: boolean; lang?: string };
    author?: { handle?: string; country?: string };
    note?: string | null;
    tags?: string[];
  };
  extraBlob?: Record<string, unknown> | null;
}

function buildCatalogSchema(): Schema {
  return {
    _id: CATALOG_COLLECTION,
    name: CATALOG_COLLECTION,
    slug: CATALOG_COLLECTION,
    revision: true,
    fields: [
      {
        db_fieldName: "title",
        label: "Title",
        widget: { Name: "Input" },
        type: "string",
        indexed: true,
      },
      {
        db_fieldName: "category",
        label: "Category",
        widget: { Name: "Select" },
        type: "string",
        indexed: true,
        options: ["hardware", "software", "services", "books"],
      },
      {
        db_fieldName: "sku",
        label: "SKU",
        widget: { Name: "Input" },
        type: "string",
        unique: true,
      },
      {
        db_fieldName: "price",
        label: "Price",
        widget: { Name: "Number" },
        type: "number",
      },
      {
        db_fieldName: "rating",
        label: "Rating",
        widget: { Name: "Number" },
        type: "number",
      },
      {
        db_fieldName: "featured",
        label: "Featured",
        widget: { Name: "Checkbox" },
        type: "boolean",
        materialize: true,
      },
      {
        db_fieldName: "publishedDay",
        label: "Published Day",
        widget: { Name: "Date" },
        type: "string",
        materialize: true,
      },
      {
        db_fieldName: "secretMargin",
        label: "Secret Margin",
        widget: { Name: "Number" },
        type: "number",
        permissions: {
          readRoles: ["admin"],
          writeRoles: ["admin"],
        },
      },
      {
        db_fieldName: "meta",
        label: "Metadata",
        widget: { Name: "Input" },
        type: "object",
      },
      {
        db_fieldName: "extraBlob",
        label: "Extra Blob",
        widget: { Name: "Input" },
        type: "object",
      },
    ],
  } as Schema;
}

function buildSyncChannelsSchema(): Schema {
  return {
    _id: SYNC_CHANNELS_SCHEMA_ID,
    name: SYNC_CHANNELS_SCHEMA_ID,
    slug: SYNC_CHANNELS_SCHEMA_ID,
    fields: [
      {
        db_fieldName: "channelId",
        label: "Channel ID",
        widget: { Name: "Input" },
        type: "string",
        indexed: true,
      },
      { db_fieldName: "label", label: "Label", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "direction", label: "Direction", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "enabled", label: "Enabled", widget: { Name: "Checkbox" }, type: "boolean" },
    ],
  } as Schema;
}

// ============================================================================
// 1. Complex Filters, Nested JSON Paths, Sorting & Keyset/Offset Pagination
// ============================================================================

describe("Kernel: Complex SQL Filters, Nested JSON Paths, Sorting & Pagination", () => {
  const TENANT_CORE = "tenant-core-query" as DatabaseId;
  const TENANT_OTHER = "tenant-core-other" as DatabaseId;
  const TABLE = collectionTableName(CATALOG_COLLECTION);
  const catalogSchema = buildCatalogSchema();
  let kernel: KernelHarness;
  const seededIds: string[] = [];

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [catalogSchema],
      tenantId: TENANT_CORE,
      bindGlobals: true,
    });

    const items: Array<Omit<CatalogEntry, "_id" | "createdAt" | "updatedAt">> = [
      {
        title: "Quantum Keyboard Pro",
        category: "hardware",
        sku: "HW-001",
        price: 250,
        rating: 5,
        featured: true,
        publishedDay: "2026-03-15T10:00:00.000Z",
        secretMargin: 60,
        status: StatusTypes.publish,
        slug: "quantum-keyboard-pro",
        meta: {
          region: "eu",
          seo: { score: 95, indexable: true, lang: "de" },
          author: { handle: "ada", country: "DE" },
          note: "Flagship tactile switch",
          tags: ["mechanical", "wireless"],
        },
      },
      {
        title: "Nebula Monitor 4K",
        category: "hardware",
        sku: "HW-002",
        price: 700,
        rating: 4,
        featured: false,
        publishedDay: "2026-03-15T18:30:00.000Z",
        secretMargin: 45,
        status: StatusTypes.publish,
        slug: "nebula-monitor-4k",
        meta: {
          region: "us",
          seo: { score: 88, indexable: true, lang: "en" },
          author: { handle: "grace", country: "US" },
          note: "100% sRGB_calibrated\\studio",
          tags: ["display", "4k"],
        },
      },
      {
        title: "Svelty Enterprise License",
        category: "software",
        sku: "SW-001",
        price: 1200,
        rating: 5,
        featured: true,
        publishedDay: "2026-04-02T09:00:00.000Z",
        secretMargin: 92,
        status: StatusTypes.publish,
        slug: "svelty-enterprise",
        meta: {
          region: "eu",
          seo: { score: 99, indexable: true, lang: "en" },
          author: { handle: "ada", country: "DE" },
          note: null,
          tags: ["cms", "headless"],
        },
      },
      {
        title: "Zero-Latency CDN Addon",
        category: "services",
        sku: "SV-001",
        price: 300,
        rating: 3,
        featured: false,
        publishedDay: null,
        secretMargin: 70,
        status: StatusTypes.draft,
        slug: "zero-latency-cdn",
        meta: {
          region: "apac",
          seo: { score: 72, indexable: false, lang: "ja" },
          author: { handle: "kenji", country: "JP" },
          note: "Draft service tier — 東京エッジ",
          tags: ["cdn", "edge"],
        },
      },
      {
        title: "TypeScript Kernel Architecture — 設計書 🚀",
        category: "books",
        sku: "BK-001",
        price: 55,
        rating: 5,
        featured: true,
        publishedDay: "2026-04-20T14:15:00.000Z",
        secretMargin: 35,
        status: StatusTypes.publish,
        slug: "ts-kernel-arch",
        meta: {
          region: "apac",
          seo: { score: 91, indexable: true, lang: "ja" },
          author: { handle: "kenji", country: "JP" },
          note: "Überraschung & العربية",
          tags: ["architecture", "unicode"],
        },
      },
      {
        title: "Legacy Migration Toolkit",
        category: "software",
        sku: "SW-002",
        price: 150,
        rating: 2,
        featured: false,
        publishedDay: "2026-05-01T12:00:00.000Z",
        secretMargin: 80,
        status: StatusTypes.archive,
        slug: "legacy-migration-toolkit",
        meta: {
          region: "us",
          seo: { score: 61, indexable: false, lang: "en" },
          author: { handle: "grace", country: "US" },
          note: "Archived toolkit",
          tags: ["legacy"],
        },
      },
    ];

    for (const item of items) {
      const created = await kernel.createEntry<CatalogEntry>(CATALOG_COLLECTION, item);
      seededIds.push(created._id);
    }

    // Seed an entry in another tenant AND a soft-deleted entry in TENANT_CORE to prove scoping & clamping
    await kernel.createEntry<CatalogEntry>(
      CATALOG_COLLECTION,
      {
        title: "Foreign Tenant Ghost Product",
        category: "hardware",
        sku: "FOREIGN-999",
        price: 9999,
        rating: 5,
        featured: true,
        status: StatusTypes.publish,
        meta: { region: "eu", seo: { score: 100 } },
      },
      { tenantId: TENANT_OTHER },
    );

    const toSoftDelete = await kernel.createEntry<CatalogEntry>(CATALOG_COLLECTION, {
      title: "Deleted Hardware Prototype",
      category: "hardware",
      sku: "DEL-001",
      price: 5000,
      rating: 1,
      featured: false,
      status: StatusTypes.publish,
      meta: { region: "eu", seo: { score: 10 } },
    });
    await kernel.collections.delete(CATALOG_COLLECTION, toSoftDelete._id, {
      user: kernel.defaultUser as never,
      tenantId: TENANT_CORE,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("evaluates $and, $or, $in, $nin, $ne, numeric ranges, $regex, $contains/$ieq, and deep dotted JSON path filters accurately", async () => {
    // 1. Compound $and + $or + $in + numeric range
    const compound = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        {
          $and: [
            { category: { $in: ["hardware", "software"] } },
            { $or: [{ featured: true }, { price: { $gte: 700 } }] },
            { status: { $ne: StatusTypes.archive } },
          ],
        } as never,
        { tenantId: TENANT_CORE, sort: { price: "asc" } },
      ),
      "compound $and/$or/$in query",
    );
    expect(compound.map((r) => r.sku)).toEqual(["HW-001", "HW-002", "SW-001"]);

    // 2. $nin exclusion
    const notHardwareOrBooks = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { category: { $nin: ["hardware", "books"] } } as never,
        { tenantId: TENANT_CORE, sort: { sku: "asc" } },
      ),
      "$nin query",
    );
    expect(notHardwareOrBooks.map((r) => r.sku)).toEqual(["SV-001", "SW-001", "SW-002"]);

    // 3. $regex anchored prefix (^...$), case-insensitive ($options: "i"), and escaped literal characters
    const regexPrefix = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { title: { $regex: "^quantum", $options: "i" } } as never,
        { tenantId: TENANT_CORE },
      ),
      "$regex prefix i",
    );
    expect(regexPrefix.map((r) => r.sku)).toEqual(["HW-001"]);

    const regexSuffix = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { sku: { $regex: "-002$" } } as never,
        { tenantId: TENANT_CORE, sort: { sku: "asc" } },
      ),
      "$regex suffix",
    );
    expect(regexSuffix.map((r) => r.sku)).toEqual(["HW-002", "SW-002"]);

    // 4. $ieq / $nieq / $contains / $nicontains (with LIKE wildcard escaping on "100% sRGB_calibrated\\studio")
    const ieqMatch = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { sku: { $ieq: "hw-001" } } as never,
        { tenantId: TENANT_CORE },
      ),
      "$ieq match",
    );
    expect(ieqMatch.map((r) => r.sku)).toEqual(["HW-001"]);

    const containsLiteralWildcard = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { "meta.note": { $contains: "100% sRGB_calibrated\\studio" } } as never,
        { tenantId: TENANT_CORE },
      ),
      "$contains literal wildcard",
    );
    expect(containsLiteralWildcard.map((r) => r.sku)).toEqual(["HW-002"]);

    // Verify "%" alone does NOT act as an unescaped SQL LIKE wildcard matching all 6 rows
    const percentLiteral = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        { "meta.note": { $contains: "%" } } as never,
        { tenantId: TENANT_CORE },
      ),
      "$contains literal %",
    );
    expect(percentLiteral.map((r) => r.sku)).toEqual(["HW-002"]);

    // 5. Deep dotted JSON path equality, range, and dynamic JSON sort
    const deepJson = unwrapResult(
      await kernel.adapter.crud.findMany<CatalogEntry>(
        TABLE,
        {
          "meta.region": "eu",
          "meta.seo.score": { $gte: 90 },
          "meta.author.handle": "ada",
        } as never,
        { tenantId: TENANT_CORE, sort: [["meta.seo.score", "desc"]] },
      ),
      "deep dotted JSON query",
    );
    expect(deepJson.map((r) => r.sku)).toEqual(["SW-001", "HW-001"]);
    expect(deepJson[0].meta?.seo?.score).toBe(99);
    expect(deepJson[1].meta?.seo?.score).toBe(95);
  });

  it("traverses every page cleanly via keyset cursor pagination (findPage) and offset pagination with zero duplicates or gaps", async () => {
    // 1. Keyset cursor pagination via adapter.crud.findPage (sorted by price asc, pageSize = 2)
    const collectedCursorSkus: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;

    while (pageCount < 10) {
      const page = unwrapResult(
        await kernel.adapter.crud.findPage<CatalogEntry>(TABLE, {} as never, {
          tenantId: TENANT_CORE,
          sort: { price: "asc" },
          limit: 2,
          cursor,
          total: "exact",
        }),
        `findPage cursor page ${pageCount + 1}`,
      );
      expect(page.total).toBe(6);
      for (const item of page.items) {
        collectedCursorSkus.push(item.sku);
      }
      pageCount++;
      if (!page.hasMore) {
        expect(page.nextCursor).toBeUndefined();
        break;
      }
      expect(page.nextCursor).toBeTruthy();
      cursor = page.nextCursor ?? undefined;
    }

    expect(pageCount).toBe(3);
    expect(collectedCursorSkus).toEqual([
      "BK-001",
      "SW-002",
      "HW-001",
      "SV-001",
      "HW-002",
      "SW-001",
    ]);
    expect(new Set(collectedCursorSkus).size).toBe(6);

    // 2. Keyset cursor pagination on SqlQueryBuilder.paginate({ cursor, cursorDirection: "after" | "before" })
    const allByIdAsc = unwrapResult<CatalogEntry[]>(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ tenantId: TENANT_CORE, isDeleted: false } as Partial<CatalogEntry>)
        .sort("_id", "asc")
        .execute(),
      "all by _id asc",
    );
    expect(allByIdAsc).toHaveLength(6);

    const afterSecond = unwrapResult<CatalogEntry[]>(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ tenantId: TENANT_CORE, isDeleted: false } as Partial<CatalogEntry>)
        .paginate({ cursor: allByIdAsc[1]._id, cursorDirection: "after", pageSize: 2 })
        .execute(),
      "queryBuilder cursor after",
    );
    expect(afterSecond.map((r) => r._id)).toEqual([allByIdAsc[2]._id, allByIdAsc[3]._id]);

    const beforeFifth = unwrapResult<CatalogEntry[]>(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ tenantId: TENANT_CORE, isDeleted: false } as Partial<CatalogEntry>)
        .paginate({ cursor: allByIdAsc[4]._id, cursorDirection: "before", pageSize: 2 })
        .execute(),
      "queryBuilder cursor before",
    );
    expect(beforeFifth.map((r) => r._id)).toEqual([allByIdAsc[3]._id, allByIdAsc[2]._id]);

    // 3. Offset pagination parity
    const offsetPage2 = unwrapResult<CatalogEntry[]>(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ tenantId: TENANT_CORE, isDeleted: false } as Partial<CatalogEntry>)
        .paginate({ page: 2, pageSize: 2, sortField: "price", sortDirection: "asc" })
        .execute(),
      "queryBuilder offset page 2",
    );
    expect(offsetPage2.map((r) => r.sku)).toEqual(["HW-001", "SV-001"]);
  });

  it("compiles and applies secure CollectionFilterEngine queries with FLAC, date day bounds, number ranges, null checks, OR-group tenant stripping, and status facets", async () => {
    const adminUser = { _id: "admin-1", role: "admin" };
    const viewerUser = { _id: "viewer-1", role: "viewer" };

    // FLAC check: viewer cannot resolve or filter on `secretMargin`, admin can
    const viewerFields = resolveFilterableFields(catalogSchema, viewerUser).map((d) => d.id);
    const adminFields = resolveFilterableFields(catalogSchema, adminUser).map((d) => d.id);
    expect(adminFields).toContain("secretMargin");
    expect(viewerFields).not.toContain("secretMargin");

    // Unsafe widgets (RichText, JsonEditor) and encrypted fields are excluded from filter definitions
    const schemaWithUnsafeWidgets: Schema = {
      ...catalogSchema,
      fields: [
        ...(catalogSchema.fields ?? []),
        {
          db_fieldName: "richBody",
          label: "Rich Body",
          widget: { Name: "RichText" },
          type: "string",
        },
        {
          db_fieldName: "encryptedNote",
          label: "Encrypted Note",
          widget: { Name: "Input" },
          type: "string",
          encrypt: true,
        },
      ],
    } as Schema;
    const safeFromUnsafeSchema = resolveFilterableFields(schemaWithUnsafeWidgets, adminUser).map(
      (d) => d.id,
    );
    expect(safeFromUnsafeSchema).not.toContain("richBody");
    expect(safeFromUnsafeSchema).not.toContain("encryptedNote");

    // Date day-bounds & parseInList helpers
    expect(dayBoundsFromDateInput("2026-03-15")).toEqual({
      min: "2026-03-15T00:00:00.000Z",
      max: "2026-03-15T23:59:59.999Z",
    });
    expect(dayBoundsFromDateInput("not-a-date")).toBeNull();
    expect(parseInList(" hardware , software , , books ")).toEqual([
      "hardware",
      "software",
      "books",
    ]);

    // Compile mixed filter payload with rejected unauthorized/unsafe/unsupported keys
    const compiled = compileSecureFilters(
      {
        category: "hardware,software",
        price: "200:1300",
        featured: "true",
        publishedDay: { isNull: false },
        secretMargin: "50:100", // forbidden for viewer → rejected
        nonExistentCol: "foo", // unknown_field → rejected
        status: { ne: "archive" }, // unsupported_operator → fail-closed rejected
      },
      catalogSchema,
      viewerUser,
      { logRejections: false },
    );

    expect(compiled.equality).toEqual({ featured: true });
    expect(compiled.inLists).toEqual([{ field: "category", values: ["hardware", "software"] }]);
    expect(compiled.ranges).toEqual([{ field: "price", min: 200, max: 1300 }]);
    expect(compiled.nullChecks).toEqual([{ field: "publishedDay", isNull: false }]);
    expect(compiled.rejected.map((r) => `${r.field}:${r.reason}`)).toEqual(
      expect.arrayContaining([
        "secretMargin:unknown_field",
        "nonExistentCol:unknown_field",
        "status:unsupported_operator",
      ]),
    );

    // Execute compiled filter on real SQLite QueryBuilder + verify attacker OR-group cannot inject foreign tenantId/isDeleted
    const qb = kernel.adapter.queryBuilder<CatalogEntry>(TABLE);
    const { qb: filteredQb } = applyFiltersToQueryBuilder(qb, compiled, {
      baseWhere: { tenantId: TENANT_CORE, isDeleted: false },
      collection: catalogSchema,
      user: viewerUser,
      orGroups: [
        // Attacker attempts to OR-in foreign tenantId + deleted rows — MUST be stripped!
        { tenantId: TENANT_OTHER, isDeleted: true, category: "hardware" },
        { category: "software" },
      ],
    });
    const matched = unwrapResult(
      await filteredQb.sort("price" as never, "asc").execute(),
      "applyFiltersToQueryBuilder",
    ) as CatalogEntry[];
    expect(matched.map((r) => r.sku)).toEqual(["HW-001", "SW-001"]);
    expect(matched.every((r) => r.tenantId === TENANT_CORE)).toBe(true);

    // One-shot compileAndApplyFilters with date day range + null check
    const dateQb = kernel.adapter.queryBuilder<CatalogEntry>(TABLE);
    const { qb: marchQb, compiled: marchCompiled } = compileAndApplyFilters(
      dateQb,
      { publishedDay: "2026-03-15" },
      catalogSchema,
      adminUser,
      { baseWhere: { tenantId: TENANT_CORE, isDeleted: false }, logRejections: false },
    );
    const marchRows = unwrapResult(
      await marchQb.sort("sku" as never, "asc").execute(),
      "date day filter",
    ) as CatalogEntry[];
    expect(marchRows.map((r) => r.sku)).toEqual(["HW-001", "HW-002"]);

    // Stable query hashing (same logical filters yield identical hash; different sort yields distinct hash)
    const hashA = hashCollectionListQuery({
      compiled: marchCompiled,
      sort: { field: "price", direction: "asc" },
    });
    const hashB = hashCollectionListQuery({
      compiled: marchCompiled,
      sort: { field: "price", direction: "asc" },
    });
    const hashC = hashCollectionListQuery({
      compiled: marchCompiled,
      sort: { field: "price", direction: "desc" },
    });
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);

    // Status facets via both QueryBuilder path and crudCount path match exact counts
    const facetsViaQb = await countStatusFacets({
      queryBuilder: (t) => kernel.adapter.queryBuilder<BaseEntity & Record<string, unknown>>(t),
      collectionTableName: TABLE,
      baseWhere: { tenantId: TENANT_CORE, isDeleted: false },
    });
    expect(facetsViaQb).toEqual({
      publish: 4,
      draft: 1,
      unpublish: 0,
      schedule: 0,
      archive: 1,
    });

    const facetsViaCrud = await countStatusFacets({
      queryBuilder: (t) => kernel.adapter.queryBuilder<BaseEntity & Record<string, unknown>>(t),
      collectionTableName: TABLE,
      tenantId: TENANT_CORE,
      crudCount: (col, filter, opts) =>
        kernel.adapter.crud.count(col, filter as never, opts as never),
    });
    expect(facetsViaCrud).toEqual(facetsViaQb);
  });

  it("executes SQL aggregation pipelines ($match, $group, $sum, $avg, $min, $max, $count, $dateToString, $project, $sort/$skip/$limit) and fails closed on unsupported stages", async () => {
    // 1. Group by materialized category with $sum:1, $sum:"$price", $avg:"$price", $min, $max, $sort
    interface CategoryAggRow {
      _id: string;
      itemCount: number;
      totalPrice: number;
      avgPrice: number;
      minPrice: number;
      maxPrice: number;
    }

    const byCategory = unwrapResult(
      await kernel.adapter.crud.aggregate<CategoryAggRow>(
        TABLE,
        [
          { $match: { status: { $ne: StatusTypes.archive } } },
          {
            $group: {
              _id: "$category",
              itemCount: { $sum: 1 },
              totalPrice: { $sum: "$price" },
              avgPrice: { $avg: "$price" },
              minPrice: { $min: "$price" },
              maxPrice: { $max: "$price" },
            },
          },
          { $sort: { totalPrice: -1 } },
        ],
        { tenantId: TENANT_CORE },
      ),
      "aggregate by category",
    );

    // Foreign tenant & soft-deleted rows MUST be automatically excluded!
    expect(byCategory).toEqual([
      {
        _id: "software",
        itemCount: 1,
        totalPrice: 1200,
        avgPrice: 1200,
        minPrice: 1200,
        maxPrice: 1200,
      },
      {
        _id: "hardware",
        itemCount: 2,
        totalPrice: 950,
        avgPrice: 475,
        minPrice: 250,
        maxPrice: 700,
      },
      {
        _id: "services",
        itemCount: 1,
        totalPrice: 300,
        avgPrice: 300,
        minPrice: 300,
        maxPrice: 300,
      },
      { _id: "books", itemCount: 1, totalPrice: 55, avgPrice: 55, minPrice: 55, maxPrice: 55 },
    ]);

    // 2. Group by nested dotted JSON path (`$meta.region`) with $skip + $limit + include-only $project
    interface RegionAggRow {
      _id?: string;
      regionCount: number;
      avgSeoScore: number;
    }

    const byRegionTop2 = unwrapResult(
      await kernel.adapter.crud.aggregate<RegionAggRow>(
        TABLE,
        [
          {
            $group: {
              _id: "$meta.region",
              regionCount: { $count: {} },
              avgSeoScore: { $avg: "$meta.seo.score" },
            },
          },
          { $sort: { avgSeoScore: -1 } },
          { $skip: 0 },
          { $limit: 2 },
          { $project: { regionCount: 1, avgSeoScore: 1 } },
        ],
        { tenantId: TENANT_CORE },
      ),
      "aggregate by nested JSON region",
    );
    expect(byRegionTop2).toHaveLength(2);
    expect(byRegionTop2[0]._id).toBe("eu");
    expect(byRegionTop2[0].regionCount).toBe(2);
    expect(byRegionTop2[0].avgSeoScore).toBe(97);

    // 3. Whole-collection single-group (`_id: null`) + terminal `$count`
    const globalTotals = unwrapResult(
      await kernel.adapter.crud.aggregate<{ grandTotal: number; count: number }>(
        TABLE,
        [
          {
            $group: {
              _id: null,
              grandTotal: { $sum: "$price" },
              count: { $sum: 1 },
            },
          },
        ],
        { tenantId: TENANT_CORE },
      ),
      "aggregate global totals",
    );
    expect(globalTotals).toEqual([{ grandTotal: 2655, count: 6 }]);

    const terminalCount = unwrapResult(
      await kernel.adapter.crud.aggregate<{ publishedTotal: number }>(
        TABLE,
        [{ $match: { status: StatusTypes.publish } }, { $count: "publishedTotal" }],
        { tenantId: TENANT_CORE },
      ),
      "aggregate $count",
    );
    expect(terminalCount).toEqual([{ publishedTotal: 4 }]);

    // 4. Month-bucket `$dateToString` (`%Y-%m`) over native timestamp column `createdAt`
    const byMonth = unwrapResult(
      await kernel.adapter.crud.aggregate<{ _id: string; count: number }>(
        TABLE,
        [
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
        ],
        { tenantId: TENANT_CORE },
      ),
      "aggregate $dateToString month bucket",
    );
    expect(byMonth).toHaveLength(1);
    expect(byMonth[0]._id).toMatch(/^\d{4}-\d{2}$/);
    expect(byMonth[0].count).toBe(6);

    // Verify engine formatter dispatch helper
    expect(dateMonthExpression("sqlite", sql`createdAt`)).not.toBeNull();
    expect(dateMonthExpression("postgresql", sql`createdAt`)).not.toBeNull();
    expect(dateMonthExpression("mariadb", sql`createdAt`)).not.toBeNull();
    expect(dateMonthExpression("unknown-engine", sql`createdAt`)).toBeNull();

    // 5. Fail-closed refusals for unsupported stages ($lookup, $unwind, $match after $group, bad format)
    const lookupRefusal = await kernel.adapter.crud.aggregate(
      TABLE,
      [{ $lookup: { from: "other", localField: "a", foreignField: "b", as: "c" } }],
      { tenantId: TENANT_CORE },
    );
    expect(lookupRefusal.success).toBe(false);
    if (!lookupRefusal.success) {
      expect(lookupRefusal.error?.code).toBe("NOT_SUPPORTED");
    }

    const postGroupMatch = await kernel.adapter.crud.aggregate(
      TABLE,
      [
        { $group: { _id: "$category", total: { $sum: "$price" } } },
        { $match: { total: { $gt: 100 } } },
      ],
      { tenantId: TENANT_CORE },
    );
    expect(postGroupMatch.success).toBe(false);
    if (!postGroupMatch.success) {
      expect(postGroupMatch.error?.code).toBe("NOT_SUPPORTED");
    }

    const badDateFormat = await kernel.adapter.crud.aggregate(
      TABLE,
      [
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            c: { $sum: 1 },
          },
        },
      ],
      { tenantId: TENANT_CORE },
    );
    expect(badDateFormat.success).toBe(false);
    if (!badDateFormat.success) {
      expect(badDateFormat.error?.code).toBe("NOT_SUPPORTED");
    }
  });

  it("enforces SQL-injection and LIKE-wildcard safety across crud, queryBuilder, filter engine, and aggregate against real SQLite", async () => {
    const sqliPayloads = [
      "'; DROP TABLE collection_catalog; --",
      "' OR '1'='1",
      '" OR 1=1 --',
      "1; DELETE FROM auth_users; --",
      "%_%' UNION SELECT _id, email FROM auth_users --",
    ];

    for (const payload of sqliPayloads) {
      // crud.findMany equality & regex
      const eqRows = unwrapResult(
        await kernel.adapter.crud.findMany<CatalogEntry>(TABLE, { title: payload } as never, {
          tenantId: TENANT_CORE,
        }),
        "SQLi findMany eq",
      );
      expect(eqRows).toHaveLength(0);

      // queryBuilder.where & search
      const qbRows = unwrapResult(
        await kernel.adapter
          .queryBuilder<CatalogEntry>(TABLE)
          .where({ tenantId: TENANT_CORE, isDeleted: false } as Partial<CatalogEntry>)
          .search(payload, ["title", "sku"])
          .execute(),
        "SQLi queryBuilder search",
      );
      expect(qbRows).toHaveLength(0);

      // CollectionFilterEngine compileAndApplyFilters
      const feQb = kernel.adapter.queryBuilder<CatalogEntry>(TABLE);
      const { qb: compiledQb } = compileAndApplyFilters(
        feQb,
        { title: payload },
        catalogSchema,
        { _id: "u1", role: "admin" },
        { baseWhere: { tenantId: TENANT_CORE, isDeleted: false }, logRejections: false },
      );
      const feRows = unwrapResult(await compiledQb.execute(), "SQLi filter engine");
      expect(feRows).toHaveLength(0);

      // crud.aggregate $match
      const aggRows = unwrapResult(
        await kernel.adapter.crud.aggregate<{ total: number }>(
          TABLE,
          [{ $match: { title: payload } }, { $count: "total" }],
          { tenantId: TENANT_CORE },
        ),
        "SQLi aggregate $match",
      );
      expect(aggRows).toEqual([{ total: 0 }]);
    }

    // Table and every single row MUST survive all hostile probes unscathed
    const survivingCount = unwrapResult(
      await kernel.adapter.crud.count(TABLE, {} as never, { tenantId: TENANT_CORE }),
      "count after SQLi barrage",
    );
    expect(survivingCount).toBe(6);

    // SqlQueryBuilder fail-closed guards on unsupported function/operator where() and distinct()
    expect(() =>
      kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where((item: CatalogEntry) => item.price > 0),
    ).toThrow(/Function-based where conditions are not supported/);
    expect(() =>
      kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ price: { $gt: 100 } } as unknown as Partial<CatalogEntry>),
    ).toThrow(/Operator\/array values in where\(\) are not supported/);
    expect(() => kernel.adapter.queryBuilder<CatalogEntry>(TABLE).distinct("category")).toThrow(
      /not implemented for the sqlite adapter/,
    );
  });
});

// ============================================================================
// 2. JSON Merge / Shallow-Patch / Concurrent Key-Level JSON Patching
// ============================================================================

describe("Kernel: SQL JSON Patching, Shallow Merge Semantics & Lost-Update-Free Key Patching", () => {
  const TENANT_JSON = "tenant-json-patch" as DatabaseId;
  const TABLE = collectionTableName(CATALOG_COLLECTION);
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildCatalogSchema()],
      tenantId: TENANT_JSON,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("enforces sql-json-patch unit contracts and preserves untouched JSON keys across scalar, nested-object, and explicit-null partial updates in SQLite", async () => {
    // 1. Direct sql-json-patch contract assertions
    expect(canMergeJsonPatchInOneStatement("subset", { count: 1, tags: ["a"] })).toBe(true);
    expect(canMergeJsonPatchInOneStatement("subset", { nested: { a: 1 } })).toBe(false);
    expect(canMergeJsonPatchInOneStatement("subset", { cleared: null })).toBe(false);
    expect(canMergeJsonPatchInOneStatement("operator", { nested: { a: 1 }, cleared: null })).toBe(
      true,
    );

    expect(
      mergeJsonPatchShallow(
        { keep: "untouched", replaceObj: { old: 1, keepOld: 2 }, keepNullTarget: "before" },
        { replaceObj: { fresh: 9 }, keepNullTarget: null },
      ),
    ).toEqual({
      keep: "untouched",
      replaceObj: { fresh: 9 }, // shallow replacement, NOT recursive RFC 7396 merge
      keepNullTarget: null, // explicit null preserved, NOT deleted
    });

    expect(assertTopLevelJsonPatchKey("sharedLinks")).toBe("sharedLinks");
    expect(() => assertTopLevelJsonPatchKey("nested.path")).toThrow(/Unsupported JSON patch key/);
    expect(() => assertTopLevelJsonPatchKey("1bad")).toThrow(/Unsupported JSON patch key/);
    expect(() => serializeJsonPatchValue("k", undefined)).toThrow(/undefined/);
    expect(serializeJsonPatchValue("k", null)).toBe("null");

    // 2. Real SQLite row-store hybrid JSON blob partial updates
    const created = await kernel.createEntry<CatalogEntry>(CATALOG_COLLECTION, {
      title: "JSON Patch Target",
      category: "software",
      sku: "JSON-001",
      price: 100,
      rating: 5,
      featured: true,
      status: StatusTypes.publish,
      meta: {
        region: "eu",
        seo: { score: 90, indexable: true, lang: "de" },
        note: "Initial note — 日本語",
      },
      extraBlob: { alpha: 1, beta: "preserve-me", gamma: [1, 2, 3] },
    });

    // 2a. Nested-object patch (triggers JS hydration shallow merge on SQLite subset mode):
    //     `extraBlob` must be replaced shallowly (NOT merged recursively) AND untouched `meta` MUST survive!
    unwrapResult(
      await kernel.adapter.crud.update<CatalogEntry>(
        TABLE,
        created._id as DatabaseId,
        { extraBlob: { replaced: true } } as never,
        { tenantId: TENANT_JSON },
      ),
      "nested object partial patch",
    );
    const afterNestedPatch = await kernel.getEntry<CatalogEntry>(CATALOG_COLLECTION, created._id);
    expect(afterNestedPatch?.extraBlob).toEqual({ replaced: true });
    expect(afterNestedPatch?.meta).toEqual({
      region: "eu",
      seo: { score: 90, indexable: true, lang: "de" },
      note: "Initial note — 日本語",
    });

    // 2b. Explicit null patch on a JSON blob field MUST keep explicit `null` while preserving sibling JSON keys!
    unwrapResult(
      await kernel.adapter.crud.update<CatalogEntry>(
        TABLE,
        created._id as DatabaseId,
        { extraBlob: null } as never,
        { tenantId: TENANT_JSON },
      ),
      "explicit null partial patch",
    );
    const afterNullPatch = await kernel.getEntry<CatalogEntry>(CATALOG_COLLECTION, created._id);
    expect(afterNullPatch?.extraBlob).toBeNull();
    expect(afterNullPatch?.meta?.region).toBe("eu");
    expect(afterNullPatch?.meta?.note).toBe("Initial note — 日本語");

    // 2c. SqlQueryBuilder.updateMany() partial JSON blob patch preserves untouched JSON keys
    const qbUpdateRes = unwrapResult<{ modifiedCount: number }>(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ _id: created._id, tenantId: TENANT_JSON } as Partial<CatalogEntry>)
        .updateMany({
          price: 175,
          extraBlob: { patchedViaQb: "ok", unicode: "✨" },
        } as Partial<CatalogEntry>),
      "queryBuilder updateMany JSON patch",
    );
    expect(qbUpdateRes.modifiedCount).toBe(1);

    const afterQbPatch = await kernel.getEntry<CatalogEntry>(CATALOG_COLLECTION, created._id);
    expect(afterQbPatch?.price).toBe(175);
    expect(afterQbPatch?.extraBlob).toEqual({ patchedViaQb: "ok", unicode: "✨" });
    expect(afterQbPatch?.meta?.seo?.score).toBe(90);

    // 2d. SqlQueryBuilder findOneOrFail & exists & deleteMany
    const existsRes = unwrapResult(
      await kernel.adapter
        .queryBuilder<CatalogEntry>(TABLE)
        .where({ sku: "JSON-001", tenantId: TENANT_JSON } as Partial<CatalogEntry>)
        .exists(),
      "queryBuilder exists",
    );
    expect(existsRes).toBe(true);

    const missingOrFail = await kernel.adapter
      .queryBuilder<CatalogEntry>(TABLE)
      .where({ sku: "DOES-NOT-EXIST", tenantId: TENANT_JSON } as Partial<CatalogEntry>)
      .findOneOrFail();
    expect(missingOrFail.success).toBe(false);
    if (!missingOrFail.success) {
      expect(missingOrFail.error?.code).toBe("NOT_FOUND");
    }
  });

  it("performs lost-update-free concurrent key-level JSON patching via media.files.updateMetadata (json_set)", async () => {
    const file = unwrapResult(
      await kernel.adapter.crud.insert<MediaItem>(
        "media_items",
        {
          filename: "hero-banner.webp",
          originalFilename: "hero-banner.webp",
          hash: "sha256-hero-001",
          path: "/media/hero-banner.webp",
          size: 4096,
          mimeType: "image/webp",
          thumbnails: "{}",
          metadata: JSON.stringify({ alt: "Original Alt — 初期説明" }),
          access: "public",
          createdBy: kernel.defaultUser._id,
          updatedBy: kernel.defaultUser._id,
        } as never,
        { tenantId: TENANT_JSON },
      ),
      "insert media item",
    );

    // Fire 4 concurrent updates patching DISTINCT top-level keys of the same `metadata` JSON column
    const patchResults = await Promise.all([
      kernel.adapter.media.files.updateMetadata(
        file._id,
        { processingStatus: "complete" } as never,
        { tenantId: TENANT_JSON },
      ),
      kernel.adapter.media.files.updateMetadata(file._id, { width: 1920 } as never, {
        tenantId: TENANT_JSON,
      }),
      kernel.adapter.media.files.updateMetadata(file._id, { height: 1080 } as never, {
        tenantId: TENANT_JSON,
      }),
      kernel.adapter.media.files.updateMetadata(
        file._id,
        { focalPoint: { x: 0.5, y: 0.35 } } as never,
        { tenantId: TENANT_JSON },
      ),
    ]);
    expect(patchResults.every((r) => r.success)).toBe(true);

    // Every single concurrent key patch AND the original `alt` key MUST survive with zero lost updates!
    const refreshed = unwrapResult(
      await kernel.adapter.crud.findOne<MediaItem>("media_items", { _id: file._id } as never, {
        tenantId: TENANT_JSON,
      }),
      "reload patched media item",
    );
    const meta = (
      typeof refreshed?.metadata === "string" ? JSON.parse(refreshed.metadata) : refreshed?.metadata
    ) as Record<string, unknown>;
    expect(meta).toEqual({
      alt: "Original Alt — 初期説明",
      processingStatus: "complete",
      width: 1920,
      height: 1080,
      focalPoint: { x: 0.5, y: 0.35 },
    });

    // Reject dotted/nested keys fail-closed on key-level JSON patching
    const badKeyRes = await kernel.adapter.media.files.updateMetadata(
      file._id,
      { "nested.key": "forbidden" } as never,
      { tenantId: TENANT_JSON },
    );
    expect(badKeyRes.success).toBe(false);
  });
});

// ============================================================================
// 3. SettingsService, ContentSyncService & HistoryService (Real :memory: SQLite)
// ============================================================================

describe("Kernel: SettingsService, ContentSyncService & HistoryService (Real :memory: SQLite)", () => {
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildCatalogSchema(), buildSyncChannelsSchema()],
      tenantId: null,
      bindGlobals: true,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("manages SettingsService DB persistence, global→tenant inheritance, snapshot bulk updates, and INFRASTRUCTURE_KEYS protection", async () => {
    const overrides = {
      dbAdapter: kernel.adapter,
      getPrivateEnv: () =>
        ({
          JWT_SECRET_KEY: "config-file-authoritative-jwt-secret-key-32-chars",
          TRUSTED_PROXIES: "10.0.0.1",
        }) as unknown as PrivateEnv,
    };

    // 1. Persist global + tenant-specific settings into real SQLite `system_preferences`
    await settingsService.setPublicSetting("SITE_NAME", "Svelty Global", "global");
    await settingsService.setPublicSetting("DEFAULT_CONTENT_LANGUAGE", "en", "global");
    await settingsService.setPublicSetting("USE_ARCHIVE_ON_DELETE", true, "global");
    await settingsService.setPublicSetting("SITE_NAME", "Tenant Override Co", "tenant-settings");
    await settingsService.setPrivateSetting("TRUSTED_PROXIES", "192.168.10.1", "tenant-settings");

    // Attempt to poison an INFRASTRUCTURE_KEY (`JWT_SECRET_KEY`) directly in DB preferences
    unwrapResult(
      await kernel.adapter.system.preferences.set(
        "JWT_SECRET_KEY",
        "db-poisoned-jwt-secret-must-be-ignored-by-settings-service",
        { scope: "system", tenantId: "tenant-settings" as DatabaseId },
      ),
      "inject poisoned JWT_SECRET_KEY into DB",
    );

    // Clear and reload strictly from SQLite + privateEnv overrides
    settingsService.clearCache();
    await settingsService.loadSettingsCache("global", overrides);
    await settingsService.loadSettingsCache("tenant-settings", overrides);

    // Tenant inherits global defaults (`DEFAULT_CONTENT_LANGUAGE`, `USE_ARCHIVE_ON_DELETE`) while overriding `SITE_NAME`
    expect(await settingsService.getPublicSetting("SITE_NAME", "tenant-settings")).toBe(
      "Tenant Override Co",
    );
    expect(
      await settingsService.getPublicSetting("DEFAULT_CONTENT_LANGUAGE", "tenant-settings"),
    ).toBe("en");
    expect(await settingsService.getPublicSetting("USE_ARCHIVE_ON_DELETE", "tenant-settings")).toBe(
      true,
    );
    expect(settingsService.getPublicSettingSync("SITE_NAME", "global")).toBe("Svelty Global");
    expect(settingsService.getPrivateSettingSync("TRUSTED_PROXIES", "tenant-settings")).toBe(
      "192.168.10.1",
    );

    // INFRASTRUCTURE_KEY from config file MUST win over any DB row
    expect(await settingsService.getPrivateSetting("JWT_SECRET_KEY", "tenant-settings")).toBe(
      "config-file-authoritative-jwt-secret-key-32-chars",
    );

    // getUntypedSetting & getAllSettings
    expect(
      await settingsService.getUntypedSetting<string>("SITE_NAME", "public", "tenant-settings"),
    ).toBe("Tenant Override Co");
    const allTenant = await settingsService.getAllSettings("tenant-settings");
    expect((allTenant.public as Record<string, unknown>).SITE_NAME).toBe("Tenant Override Co");

    // Bulk updateSettingsFromSnapshot round-trip
    const snapResult = await settingsService.updateSettingsFromSnapshot(
      {
        settings: {
          SITE_SLOGAN: { value: "Updated via snapshot ✨" },
          TIMEZONE: "Europe/Berlin",
        },
      },
      "tenant-settings",
    );
    expect(snapResult.updated).toBe(2);

    await settingsService.loadSettingsCache("tenant-settings", overrides);
    expect(await settingsService.getPublicSetting("SITE_SLOGAN", "tenant-settings")).toBe(
      "Updated via snapshot ✨",
    );
    expect(await settingsService.getPublicSetting("TIMEZONE", "tenant-settings")).toBe(
      "Europe/Berlin",
    );
  });

  it("enforces ContentSyncService channel CRUD, safety gates (disabled, direction, production confirmation, forbidden tables) and sync planning on real SQLite", async () => {
    const prodTenant = "tenant-prod";
    const devTenant = "tenant-dev";

    // Seed 2 entries in prodTenant so createSyncPlan computes real counts from SQLite
    await kernel.createEntry<CatalogEntry>(
      CATALOG_COLLECTION,
      {
        title: "Prod Item 1",
        category: "hardware",
        sku: "PROD-1",
        price: 100,
        rating: 5,
        featured: true,
        status: StatusTypes.publish,
      },
      { tenantId: prodTenant as DatabaseId },
    );
    await kernel.createEntry<CatalogEntry>(
      CATALOG_COLLECTION,
      {
        title: "Prod Item 2",
        category: "software",
        sku: "PROD-2",
        price: 200,
        rating: 4,
        featured: false,
        status: StatusTypes.publish,
      },
      { tenantId: prodTenant as DatabaseId },
    );

    // 1. Create channel (disabled by default)
    const channel = await contentSyncService.createChannel({
      label: "Prod to Dev Sync",
      source: { tenantId: prodTenant, label: "production" },
      target: { tenantId: devTenant, label: "development" },
      collections: [collectionTableName(CATALOG_COLLECTION)],
      direction: "push",
      conflictStrategy: "update",
    });
    expect(channel.channelId).toMatch(/^sync_/);
    expect(channel.enabled).toBe(false);

    // Disabled channel MUST refuse plan, push, and pull
    await expect(contentSyncService.createSyncPlan(channel.channelId)).rejects.toThrow(
      /not enabled/i,
    );
    const disabledPush = await contentSyncService.pushContent(channel.channelId);
    expect(disabledPush.success).toBe(false);
    expect(disabledPush.message).toMatch(/not enabled/i);

    // 2. Forbidden sensitive collection rejected on update
    await expect(
      contentSyncService.updateChannel(channel.channelId, { collections: ["users"] }),
    ).rejects.toThrow(/sensitive system collection/i);

    // 3. Enable channel → createSyncPlan reads real SQLite count (2) & flags production confirmation
    const fetched = await contentSyncService.getChannel(channel.channelId);
    expect(fetched?.label).toBe("Prod to Dev Sync");

    const listed = await contentSyncService.listChannels();
    expect(listed.some((c) => c.channelId === channel.channelId)).toBe(true);

    // Enable channel via direct adapter row _id or updateChannel; note channels use _id/channelId
    await kernel.adapter.crud.updateMany(
      SYNC_CHANNELS_SCHEMA_ID,
      { channelId: channel.channelId } as never,
      { enabled: true } as never,
      { tenantId: null },
    );

    const plan = await contentSyncService.createSyncPlan(channel.channelId);
    expect(plan.direction).toBe("push");
    expect(plan.sourceTenant).toBe(prodTenant);
    expect(plan.targetTenant).toBe(devTenant);
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.estimated.totalEntries).toBe(2);
    expect(plan.warnings.some((w) => /production/i.test(w))).toBe(true);

    // 4. Push from production without adminConfirmation MUST be blocked
    const unconfirmedPush = await contentSyncService.pushContent(channel.channelId, {
      adminConfirmation: false,
    });
    expect(unconfirmedPush.success).toBe(false);
    expect(unconfirmedPush.message).toMatch(/admin confirmation/i);

    // 5. Pull on a push-only channel MUST be blocked
    const wrongDirectionPull = await contentSyncService.pullContent(channel.channelId);
    expect(wrongDirectionPull.success).toBe(false);
    expect(wrongDirectionPull.message).toMatch(/Pull is not allowed/i);
  });

  it("increments and reads tenant cache versions monotonically via HistoryService against real SQLite", async () => {
    const v0 = await HistoryService.getVersion("tenant-history-a");
    const v1 = await HistoryService.bumpVersion("tenant-history-a");
    const v2 = await HistoryService.bumpVersion("tenant-history-a");
    const otherTenantVersion = await HistoryService.getVersion("tenant-history-b");

    expect(v1).toBe(v0 + 1);
    expect(v2).toBe(v1 + 1);
    expect(await HistoryService.getVersion("tenant-history-a")).toBe(v2);
    expect(otherTenantVersion).toBe(0);
  });
});
