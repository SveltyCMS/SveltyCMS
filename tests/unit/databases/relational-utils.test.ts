/**
 * @file tests/unit/databases/relational-utils.test.ts
 * @description Unit tests for relational database utilities and schema-aware conversions.
 *
 * Features:
 * - RFC 9562 UUIDv7 ID generation and formatting
 * - Standardized DatabaseError creation and nested error propagation
 * - Normalization of collection/path strings
 * - Schema registration and registry consistency verification
 * - Pre-resolved date conversion metadata and cache behavior
 * - Zero-allocation row-store hybrid merging and Date/timestamp normalization
 * - Boolean column coercion (0/1 -> false/true)
 * - Multi-tenant filter resolution and bypass checks
 */

import { describe, expect, it } from "vitest";
import {
  generateId,
  createDatabaseError,
  normalizePath,
  registerTableSchema,
  getTableMeta,
  assertTableRegistryConsistent,
  getTableMergeSkipKeys,
  getTableBooleanColumns,
  resolveDateConversionMeta,
  convertDatesToISO,
  convertArrayDatesToISO,
  getEffectiveTenantId,
  shouldBypassTenantCheck,
  getTenantCondition,
  applyTenantFilterToObject,
  buildRawTenantClause,
  assertSafeSqlIdentifier,
  convertIsoDatesForDrizzleWrite,
} from "@src/databases/core/relational-utils";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import type { DatabaseId } from "@src/databases/db-interface";

describe("relational-utils unit tests", () => {
  describe("generateId", () => {
    it("generates a 32-character hexadecimal string without hyphens", () => {
      const id = generateId();
      expect(typeof id).toBe("string");
      expect(id).toHaveLength(32);
      expect(/^[0-9a-f]{32}$/i.test(id)).toBe(true);
    });

    it("generates unique IDs across sequential invocations", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 50; i++) {
        ids.add(generateId());
      }
      expect(ids.size).toBe(50);
    });
  });

  describe("createDatabaseError", () => {
    it("creates a standardized DatabaseError object", () => {
      const originalErr = { code: "PG_SYNTAX_ERROR", detail: "syntax error at or near 'SELECT'" };
      const err = createDatabaseError("QUERY_FAILED", "Failed to execute query", originalErr, 500);

      expect(err.code).toBe("QUERY_FAILED");
      expect(err.message).toBe("Failed to execute query");
      expect(err.statusCode).toBe(500);
      expect(err.originalCode).toBe("PG_SYNTAX_ERROR");
      expect(err.details).toEqual(originalErr);
    });

    it("extracts originalCode from nested originalError", () => {
      const nestedErr = { originalError: { code: "ER_DUP_ENTRY" } };
      const err = createDatabaseError("DUPLICATE_KEY", "Duplicate key", nestedErr);

      expect(err.originalCode).toBe("ER_DUP_ENTRY");
    });
  });

  describe("normalizePath", () => {
    it("strips leading and trailing slashes", () => {
      expect(normalizePath("/api/v1/content/")).toBe("api/v1/content");
      expect(normalizePath("///posts///")).toBe("posts");
    });

    it("collapses multiple consecutive slashes", () => {
      expect(normalizePath("users///profiles////details")).toBe("users/profiles/details");
    });

    it("handles single-slash or empty input", () => {
      expect(normalizePath("/")).toBe("");
      expect(normalizePath("")).toBe("");
    });
  });

  describe("registerTableSchema and registry consistency", () => {
    it("registers schema and derives boolean and merge-skip sets", () => {
      const tableName = "test_articles_custom";
      const columns = ["_id", "title", "createdAt", "updatedAt", "data", "published", "views"];
      const boolCols = ["published"];

      registerTableSchema(tableName, columns, boolCols);

      const meta = getTableMeta(tableName);
      expect(meta).toBeDefined();
      expect(meta?.columns).toContain("title");
      expect(meta?.dateCols).toEqual(expect.arrayContaining(["createdAt", "updatedAt"]));
      expect(meta?.jsonCols).toEqual(expect.arrayContaining(["data"]));
      expect(meta?.boolCols.has("published")).toBe(true);
      expect(meta?.mergeSkipKeys.has("views")).toBe(true);

      // Verify consistency assertion passes without throwing
      expect(() => assertTableRegistryConsistent(tableName)).not.toThrow();

      // Verify derived helper views
      const mergeSkip = getTableMergeSkipKeys(tableName);
      expect(mergeSkip?.has("title")).toBe(true);
      const booleans = getTableBooleanColumns(tableName);
      expect(booleans?.has("published")).toBe(true);
    });

    it("registers schema additively without losing previously registered columns", () => {
      const tableName = "test_additive_table";
      registerTableSchema(tableName, ["_id", "createdAt", "status"]);
      registerTableSchema(tableName, ["updatedAt", "isFeatured"], ["isFeatured"]);

      const meta = getTableMeta(tableName);
      expect(meta).toBeDefined();
      expect(meta?.columns).toContain("_id");
      expect(meta?.columns).toContain("createdAt");
      expect(meta?.columns).toContain("updatedAt");
      expect(meta?.columns).toContain("isFeatured");
      expect(meta?.boolCols.has("isFeatured")).toBe(true);
      expect(() => assertTableRegistryConsistent(tableName)).not.toThrow();
    });
  });

  describe("resolveDateConversionMeta", () => {
    it("returns empty schema meta for undefined table", () => {
      const meta = resolveDateConversionMeta(undefined);
      expect(meta.hasSchema).toBe(false);
      expect(meta.dateCols).toBeNull();
      expect(meta.jsonCols).toBeNull();
    });

    it("returns pre-resolved cached metadata for registered table", () => {
      const tableName = "test_meta_cache_table";
      registerTableSchema(tableName, ["_id", "createdAt", "data"]);

      const meta1 = resolveDateConversionMeta(tableName);
      const meta2 = resolveDateConversionMeta(tableName);

      expect(meta1.hasSchema).toBe(true);
      expect(meta1.dateCols).toContain("createdAt");
      expect(meta1.jsonCols).toContain("data");
      // Cache identity check
      expect(meta1).toBe(meta2);
    });

    it("differentiates skipJson flag in cache key", () => {
      const tableName = "test_meta_skip_json_table";
      registerTableSchema(tableName, ["_id", "createdAt", "data"]);

      const withJson = resolveDateConversionMeta(tableName, false);
      const withoutJson = resolveDateConversionMeta(tableName, true);

      expect(withJson.jsonCols).toContain("data");
      expect(withoutJson.jsonCols).toBeNull();
      expect(withJson).not.toBe(withoutJson);
    });
  });

  describe("convertDatesToISO and convertArrayDatesToISO", () => {
    it("converts Date objects and epoch millisecond numbers to ISO date strings", () => {
      const epochTime = 1774000000000; // > 100,000,000,000
      const dateObj = new Date("2026-05-10T12:00:00.000Z");

      const row = {
        _id: "doc1",
        createdAt: epochTime,
        updatedAt: dateObj,
        views: 42, // small int, must NOT be converted to date
      };

      const converted = convertDatesToISO(row) as Record<string, unknown>;
      expect(converted.createdAt).toBe(new Date(epochTime).toISOString());
      expect(converted.updatedAt).toBe("2026-05-10T12:00:00.000Z");
      expect(converted.views).toBe(42);
    });

    it("coerces 0 and 1 column values to booleans for registered boolean columns", () => {
      const table = "test_boolean_coercion_table";
      registerTableSchema(table, ["_id", "isActive", "isArchived"], ["isActive", "isArchived"]);

      const row = {
        _id: "doc_bool_1",
        isActive: 1,
        isArchived: 0,
      };

      const converted = convertDatesToISO(row, { table }) as Record<string, unknown>;
      expect(converted.isActive).toBe(true);
      expect(converted.isArchived).toBe(false);
    });

    it("merges JSON data blob while preserving authoritative physical columns", () => {
      const table = "test_hybrid_merge_table";
      registerTableSchema(table, ["_id", "title", "status", "data"]);

      const row = {
        _id: "doc_hybrid_1",
        title: "Authoritative Column Title",
        status: "published",
        data: JSON.stringify({
          title: "Stale Blob Title", // Should NOT override physical column
          customField: "Dynamic Value",
          tags: ["alpha", "beta"],
        }),
      };

      const converted = convertDatesToISO(row, { table }) as Record<string, unknown>;
      expect(converted.title).toBe("Authoritative Column Title");
      expect(converted.status).toBe("published");
      expect(converted.customField).toBe("Dynamic Value");
      expect(converted.tags).toEqual(["alpha", "beta"]);
      expect("data" in converted).toBe(false);
    });

    it("batch-converts an array of rows via convertArrayDatesToISO", () => {
      const table = "test_array_conversion_table";
      registerTableSchema(table, ["_id", "createdAt", "isActive"], ["isActive"]);

      const rows = [
        { _id: "1", createdAt: new Date("2026-01-01T00:00:00.000Z"), isActive: 1 },
        { _id: "2", createdAt: new Date("2026-02-01T00:00:00.000Z"), isActive: 0 },
      ];

      const converted = convertArrayDatesToISO(rows, { table });
      expect(converted).toHaveLength(2);
      expect(converted[0].createdAt).toBe("2026-01-01T00:00:00.000Z");
      expect(converted[0].isActive).toBe(true);
      expect(converted[1].createdAt).toBe("2026-02-01T00:00:00.000Z");
      expect(converted[1].isActive).toBe(false);
    });

    it("re-registering a table invalidates the compiled converter plan", () => {
      const table = "test_compiled_plan_invalidation";
      const epoch = 1774000000000;
      registerTableSchema(table, ["_id", "createdAt"]);

      const first = convertDatesToISO(
        { _id: "1", createdAt: epoch, updatedAt: epoch },
        { table, inPlace: true },
      ) as Record<string, unknown>;
      expect(first.createdAt).toBe(new Date(epoch).toISOString());
      // Not a known date column yet: the compiled plan must not touch it.
      expect(first.updatedAt).toBe(epoch);

      // The plan built above is keyed to the old column list; a second
      // registration must retire it (schema version, not just meta cache).
      registerTableSchema(table, ["_id", "createdAt", "updatedAt"]);
      const second = convertDatesToISO(
        { _id: "2", createdAt: epoch, updatedAt: epoch },
        { table, inPlace: true },
      ) as Record<string, unknown>;
      expect(second.updatedAt).toBe(new Date(epoch).toISOString());
    });

    it("in-place and copy paths of a registered table agree on every column shape", () => {
      const table = "test_compiled_path_parity";
      registerTableSchema(
        table,
        [
          "_id",
          "createdAt",
          "updatedAt",
          "publishedAt",
          "deletedAt",
          "data",
          "metadata",
          "isActive",
        ],
        ["isActive"],
      );

      const make = () => ({
        _id: "doc_parity",
        createdAt: 1774000000000, // epoch ms
        updatedAt: "2026-05-10T12:00:00.000Z", // already ISO
        publishedAt: "2026-05-10 12:00:00+00", // postgres.js text
        deletedAt: "2026-05-10 12:00:00.250", // MariaDB datetime
        data: JSON.stringify({ title: "Blob title", custom: "kept" }),
        metadata: "[]",
        isActive: 1,
      });

      const inPlace = convertArrayDatesToISO([make()], { table, inPlace: true });
      const copied = convertArrayDatesToISO([make()], { table });
      expect(inPlace).toEqual(copied);

      // `skipJson` is the "exclude data" path: JSON columns stay exactly as the
      // driver returned them (TEXT) while dates are still normalized. The copy
      // path drops them from its result (pre-existing behaviour, pinned by the
      // C3 byte-identity hashes), so only the in-place shape is asserted here.
      const inPlaceSkipJson = convertArrayDatesToISO([make()], {
        table,
        inPlace: true,
        skipJson: true,
      }) as Array<Record<string, unknown>>;
      expect(inPlaceSkipJson[0].data).toBe('{"title":"Blob title","custom":"kept"}');
      expect(inPlaceSkipJson[0].publishedAt).toBe("2026-05-10T12:00:00.000Z");
      expect(inPlaceSkipJson[0].deletedAt).toBe("2026-05-10T12:00:00.250Z");
    });
  });

  describe("tenant resolution and filter utilities", () => {
    it("returns undefined when tenantId is not provided or is 'global'", () => {
      expect(getEffectiveTenantId(undefined)).toBeUndefined();
      expect(getEffectiveTenantId({ tenantId: "global" as DatabaseId })).toBeUndefined();
    });

    it("returns DatabaseId or null for specific tenantId values", () => {
      expect(getEffectiveTenantId({ tenantId: "tenant_custom" as DatabaseId })).toBe(
        "tenant_custom",
      );
      expect(getEffectiveTenantId({ tenantId: null })).toBeNull();
    });

    it("evaluates shouldBypassTenantCheck with system scope", () => {
      const normalResult = shouldBypassTenantCheck({});
      expect(normalResult).toBe(false);

      const systemOpts = withSystemScope("testing");
      expect(shouldBypassTenantCheck(systemOpts)).toBe(true);
    });

    it("builds correct tenant condition or bypasses when system scoped", () => {
      const mockCol = { name: "tenantId" };

      // Normal tenant condition
      const cond = getTenantCondition(mockCol, { tenantId: "tenant-123" as DatabaseId });
      expect(cond).toBeDefined();

      // Bypassed condition
      const systemOpts = withSystemScope("testing", { tenantId: "tenant-123" as DatabaseId });
      const bypassedCond = getTenantCondition(mockCol, systemOpts);
      expect(bypassedCond).toBeUndefined();
    });

    it("applies tenantId to filter object unless bypassed", () => {
      const baseFilter = { status: "active" };
      const filtered = applyTenantFilterToObject(baseFilter, {
        tenantId: "tenant_abc" as DatabaseId,
      });
      expect(filtered).toEqual({ status: "active", tenantId: "tenant_abc" });

      const systemOpts = withSystemScope("testing", { tenantId: "tenant_abc" as DatabaseId });
      const bypassed = applyTenantFilterToObject(baseFilter, systemOpts);
      expect(bypassed).toEqual({ status: "active" });
    });

    it("buildRawTenantClause pins explicit global scope (null) to IS NULL, never skips it", () => {
      // Regression: `!options?.tenantId` used to treat null (global) and undefined
      // (unset) identically, dropping the tenant predicate on raw SQL paths and
      // allowing cross-tenant reads/writes.
      expect(buildRawTenantClause({ tenantId: null }, "sqlite")).toEqual({
        sql: ' AND "tenantId" IS NULL',
        params: [],
      });
      expect(buildRawTenantClause({ tenantId: null }, "mysql")).toEqual({
        sql: " AND `tenantId` IS NULL",
        params: [],
      });
      // Unset / global / bypassed still return the empty clause.
      expect(buildRawTenantClause(undefined, "sqlite")).toEqual({ sql: "", params: [] });
      expect(buildRawTenantClause({ tenantId: "global" as DatabaseId }, "sqlite")).toEqual({
        sql: "",
        params: [],
      });
      // A concrete tenant is bound as a parameter, never inlined.
      expect(buildRawTenantClause({ tenantId: "tenant_1" as DatabaseId }, "sqlite")).toEqual({
        sql: ' AND "tenantId" = ?',
        params: ["tenant_1"],
      });
    });
  });

  describe("assertSafeSqlIdentifier", () => {
    it("allows standard alphanumeric and underscore identifiers", () => {
      expect(() => assertSafeSqlIdentifier("users")).not.toThrow();
      expect(() => assertSafeSqlIdentifier("table_name_123")).not.toThrow();
      expect(() => assertSafeSqlIdentifier("_private_col")).not.toThrow();
    });

    it("rejects malicious or invalid SQL identifiers", () => {
      expect(() => assertSafeSqlIdentifier("users; DROP TABLE users;--")).toThrow();
      expect(() => assertSafeSqlIdentifier("table name")).toThrow();
      expect(() => assertSafeSqlIdentifier("col-name")).toThrow();
      expect(() => assertSafeSqlIdentifier("")).toThrow();
    });

    it("enforces identifier length <= 63 characters", () => {
      expect(() => assertSafeSqlIdentifier("a".repeat(63))).not.toThrow();
      expect(() => assertSafeSqlIdentifier("a".repeat(64))).toThrow(/63 chars/);
    });
  });

  describe("convertIsoDatesForDrizzleWrite", () => {
    const ISO = "2026-09-21T19:01:20.779Z";

    it("converts ISO date text to Date objects for a registered table's date columns", () => {
      registerTableSchema("collection_drizzle_probe", [
        "_id",
        "data",
        "createdAt",
        "updatedAt",
        "publishedAt",
      ]);

      const values = convertIsoDatesForDrizzleWrite(
        { _id: "x", createdAt: ISO, updatedAt: ISO, publishedAt: null, title: ISO },
        "collection_drizzle_probe",
      ) as Record<string, unknown>;

      expect(values.createdAt).toBeInstanceOf(Date);
      expect((values.updatedAt as Date).toISOString()).toBe(ISO);
      expect(values.publishedAt).toBeNull();
      expect(values.title).toBe(ISO);
    });

    it("leaves non-date strings alone", () => {
      const values = convertIsoDatesForDrizzleWrite({
        status: "pending",
        lastError: "No handler registered for task type: probe",
        nextRunAt: ISO,
      }) as Record<string, unknown>;

      expect(values.lastError).toBe("No handler registered for task type: probe");
      expect(values.nextRunAt).toBeInstanceOf(Date);
    });

    it("keeps Date instances and JSON values", () => {
      const date = new Date(ISO);
      const values = convertIsoDatesForDrizzleWrite({
        updatedAt: date,
        tags: ["a", "b"],
        data: { nested: [1, 2] },
      }) as Record<string, unknown>;

      expect(values.updatedAt).toBe(date);
      expect(values.tags).toEqual(["a", "b"]);
      expect(values.data).toEqual({ nested: [1, 2] });
    });

    it("walks row arrays in place", () => {
      const rows = [
        { key: "a", createdAt: ISO, updatedAt: ISO },
        { key: "b", createdAt: ISO, updatedAt: ISO },
      ];
      const out = convertIsoDatesForDrizzleWrite(rows) as Array<Record<string, unknown>>;

      expect(out).toBe(rows);
      for (const row of out) {
        expect(row.createdAt).toBeInstanceOf(Date);
        expect(row.updatedAt).toBeInstanceOf(Date);
      }
    });
  });
});
