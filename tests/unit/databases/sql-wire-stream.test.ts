/**
 * @file tests/unit/databases/sql-wire-stream.test.ts
 * @description Unit tests for the SQL wire-stream layer: canonical list-row projection,
 * validation cache eviction bounds, ETag parity across engines, and shared wire helpers.
 *
 * Features:
 * - projectListRow drops platform-managed system columns without mutating input
 * - validateWireListInput per-table validation cache eviction at 256 entries
 * - MariaDB/PostgreSQL wire ETag parity and shared stream helpers
 */

import { describe, expect, it } from "vitest";
import {
  projectListRow,
  validateWireListInput,
  type WireColumnLookup,
  buildPointWireSqlTemplates,
  resolvePointWireQuery,
} from "@src/databases/core/sql-wire-stream";
import { MariadbWireStreamEngine } from "@src/databases/mariadb/mariadb-wire-stream";
import { PostgresWireStreamEngine } from "@src/databases/postgresql/postgresql-wire-stream";
import type { DatabaseId } from "@src/databases/db-interface";
import { matchesVersion, versionTokenString } from "@utils/optimistic-lock";

describe("sql-wire-list-row", () => {
  const SYSTEM_COLUMNS = [
    "tenantId",
    "createdAt",
    "updatedAt",
    "isDeleted",
    "deletedAt",
    "deletedBy",
    "collection",
    "locale",
    "publishedAt",
  ] as const;

  /** A row shaped like the ORM fallback: every physical column plus content. */
  function fallbackRow(): Record<string, unknown> {
    const row: Record<string, unknown> = {
      _id: "20000000-0000-7000-8000-000000000001",
      status: "published",
      slug: "probe-split-1",
      title: "Probe article",
      content: "Lorem ipsum",
      count: 10,
    };
    for (const column of SYSTEM_COLUMNS) {
      row[column] = column === "isDeleted" ? false : `${column}-value`;
    }
    return row;
  }

  describe("projectListRow (API-09)", () => {
    it("drops every platform-managed system column", () => {
      const projected = projectListRow(fallbackRow());
      for (const column of SYSTEM_COLUMNS) {
        expect(column in projected).toBe(false);
      }
    });

    it("keeps identity, publication control and content", () => {
      const projected = projectListRow(fallbackRow());
      expect(projected).toEqual({
        _id: "20000000-0000-7000-8000-000000000001",
        status: "published",
        slug: "probe-split-1",
        title: "Probe article",
        content: "Lorem ipsum",
        count: 10,
      });
    });

    it("returns the input reference unchanged when no system column is present", () => {
      const clean = { _id: "1", status: "draft", slug: "a", title: "A" };
      expect(projectListRow(clean)).toBe(clean);
    });

    it("never mutates the caller's row (the SDK cache / L2 may reference it)", () => {
      const row = fallbackRow();
      projectListRow(row);
      for (const column of SYSTEM_COLUMNS) {
        expect(column in row).toBe(true);
      }
      expect(row._id).toBe("20000000-0000-7000-8000-000000000001");
    });

    it("projects only the rows that need it — one request, one row shape", () => {
      const dirty = fallbackRow();
      const clean = { _id: "2", status: "draft", slug: "b", title: "B" };
      const [projectedDirty, projectedClean] = [dirty, clean].map(projectListRow);
      expect(projectedDirty).not.toBe(dirty);
      expect(projectedClean).toBe(clean);
      expect(Object.keys(projectedDirty).sort()).toEqual(
        ["_id", "content", "count", "slug", "status", "title"].sort(),
      );
    });
  });
});

describe("sql-wire-stream-cache-eviction", () => {
  const WIRE_LIST_VALIDATION_CACHE_MAX = 256;

  describe("validateWireListInput cache eviction", () => {
    it("keeps serving correct results past the 256-entry per-table cap", () => {
      // A single unique table object is the WeakMap key; every sort field is a
      // distinct raw cache key.
      const table = {};
      const executor: WireColumnLookup = {
        getColumn: (_t: unknown, name: string) =>
          name === "data" || name === "_id" || name.startsWith("f") ? {} : null,
      };

      // Fill the cache to capacity, then add one more to force an eviction.
      for (let i = 0; i <= WIRE_LIST_VALIDATION_CACHE_MAX; i++) {
        const res = validateWireListInput(
          executor,
          table,
          { sortField: `f${i}`, sortDirection: "asc" },
          '"',
        );
        expect(res).not.toBeNull();
        expect(res?.orderClause).toBe(`ORDER BY "f${i}" ASC, "_id" ASC`);
      }

      // The first key was evicted, but re-querying it still produces the same
      // correct result (recomputed transparently).
      const recomputed = validateWireListInput(
        executor,
        table,
        { sortField: "f0", sortDirection: "asc" },
        '"',
      );
      expect(recomputed?.orderClause).toBe(`ORDER BY "f0" ASC, "_id" ASC`);
    });
  });
});

describe("wire-etag-parity", () => {
  /** Drizzle keys table columns under this global symbol. */
  const COLUMNS = Symbol.for("drizzle:Columns");

  const ISO = "2026-10-21T15:04:05.123Z";

  function tableWith(columnNames: string[]): Record<symbol, Record<string, unknown>> {
    const columns: Record<string, unknown> = {};
    for (const name of columnNames) columns[name] = { name };
    return { [COLUMNS]: columns };
  }

  const table = tableWith([
    "_id",
    "tenantId",
    "status",
    "isDeleted",
    "createdAt",
    "updatedAt",
    "data",
  ]);

  function getColumn(target: Record<symbol, Record<string, unknown>>, name: string) {
    return target[COLUMNS]?.[name];
  }

  /** Fake MariaDB executor that records the compiled SQL and answers with one row. */
  function mariaExecutorFor(row: Record<string, unknown>) {
    const statements: string[] = [];
    return {
      statements,
      executor: {
        getColumn,
        getRawExec: () => async (sqlText: string) => {
          statements.push(sqlText);
          return [row];
        },
      },
    };
  }

  /** Fake PostgreSQL executor/exec pair recording the compiled SQL. */
  function pgExecutorFor(row: Record<string, unknown>) {
    const statements: string[] = [];
    return {
      statements,
      executor: { getColumn, sql: null },
      exec: {
        unsafe: async (sqlText: string) => {
          statements.push(sqlText);
          return [row];
        },
      },
    };
  }

  async function readMaria(row: Record<string, unknown>) {
    const { statements, executor } = mariaExecutorFor(row);
    const result = await new MariadbWireStreamEngine().findPointWireStream(
      executor as never,
      table,
      "collection_wire_etag",
      "doc-1" as DatabaseId,
      {},
    );
    return { statements, result };
  }

  async function readPostgres(row: Record<string, unknown>) {
    const { statements, executor, exec } = pgExecutorFor(row);
    const result = await new PostgresWireStreamEngine().findPointWireStream(
      executor as never,
      exec as never,
      table,
      "collection_wire_etag",
      "doc-1" as DatabaseId,
      {},
    );
    return { statements, result };
  }

  describe("point wire ETag parity (MariaDB / PostgreSQL)", () => {
    it("renders the version inside SQL per dialect without driver timezone drift", async () => {
      const maria = await readMaria({
        wire_body: '{"success":true,"data":{"_id":"doc-1"}}',
        updated_at: ISO,
      });
      expect(maria.result.kind).toBe("found");
      const [mariaSql] = maria.statements;
      expect(mariaSql).toBeDefined();
      // Canonical, zone-free rendering of the stored UTC wall clock.
      expect(mariaSql).toContain("DATE_FORMAT(`updatedAt`, '%Y-%m-%dT%H:%i:%s.')");
      expect(mariaSql).toContain("MICROSECOND(`updatedAt`)");
      // The bare column is the regression: it let the driver choose the timezone.
      expect(mariaSql).not.toMatch(/,\s*`updatedAt`\s+AS\s+updated_at/i);

      const pg = await readPostgres({
        doc_text: '{"_id":"doc-1"}',
        updated_at: ISO,
      });
      expect(pg.result.kind).toBe("found");
      const [pgSql] = pg.statements;
      expect(pgSql).toBeDefined();
      // PostgreSQL selects the raw column to avoid SQL to_char compute overhead.
      expect(pgSql).toContain('"updatedAt" AS updated_at');
      expect(pgSql).not.toContain("to_char");
    });

    it("emits an ETag that matches the row version the write path compares", async () => {
      const maria = await readMaria({
        wire_body: '{"success":true,"data":{}}',
        updated_at: ISO,
      });
      expect(maria.result.kind).toBe("found");
      if (maria.result.kind !== "found") return;
      expect(maria.result.etag).toBe(`"doc-1-${ISO}"`);
      // Drizzle returns a Date, raw SQL returns the ISO string — both must match.
      expect(matchesVersion(new Date(ISO), maria.result.etag)).toBe(true);
      expect(matchesVersion(ISO, maria.result.etag)).toBe(true);
      // And the SQL rendering is idempotent through the normalizer.
      expect(versionTokenString(ISO)).toBe(ISO);

      const pg = await readPostgres({ doc_text: "{}", updated_at: ISO });
      expect(pg.result.kind).toBe("found");
      if (pg.result.kind !== "found") return;
      expect(pg.result.etag).toBe(`"doc-1-${ISO}"`);
      expect(matchesVersion(new Date(ISO), pg.result.etag)).toBe(true);
      expect(matchesVersion(ISO, pg.result.etag)).toBe(true);
      expect(versionTokenString(ISO)).toBe(ISO);
    });

    it("hydrates a PostgreSQL driver Date into the same ETag token", async () => {
      const dateObj = new Date(ISO);
      const dateResult = await new PostgresWireStreamEngine().findPointWireStream(
        { getColumn, sql: null } as never,
        { unsafe: async () => [{ doc_text: "{}", updated_at: dateObj }] } as never,
        table,
        "collection_wire_etag",
        "doc-1" as DatabaseId,
        {},
      );
      expect(dateResult.kind).toBe("found");
      if (dateResult.kind !== "found") return;
      expect(dateResult.etag).toBe(`"doc-1-${ISO}"`);
      expect(matchesVersion(dateObj, dateResult.etag)).toBe(true);
    });

    it("reports a missing row without inventing a version", async () => {
      const mariaResult = await new MariadbWireStreamEngine().findPointWireStream(
        {
          getColumn,
          getRawExec: () => async () => [],
        } as never,
        table,
        "collection_wire_etag",
        "absent" as DatabaseId,
        {},
      );
      expect(mariaResult).toEqual({ kind: "missing" });

      const pgResult = await new PostgresWireStreamEngine().findPointWireStream(
        { getColumn, sql: null } as never,
        { unsafe: async () => [] } as never,
        table,
        "collection_wire_etag",
        "absent" as DatabaseId,
        {},
      );
      expect(pgResult).toEqual({ kind: "missing" });
    });
  });
});

describe("wire-stream-shared", () => {
  describe("wire-stream-shared", () => {
    const templates = buildPointWireSqlTemplates({
      selectPrefix: 'SELECT "data" FROM "posts"',
      idExpr: '"_id" = $1',
      tenantExpr: '"tenant_id" = $2',
      tenantColQuoted: '"tenant_id"',
      statusColQuoted: '"status"',
      hasStatusCol: true,
      delSuffix: ' AND "is_deleted" = false',
      idColName: "_id",
    });

    describe("buildPointWireSqlTemplates & resolvePointWireQuery", () => {
      it("resolves tenant-scoped point read with parameters [id, tenantId]", () => {
        const resolved = resolvePointWireQuery(templates, "post-1" as DatabaseId, {
          tenantId: "tenant-a" as DatabaseId,
        });
        expect(resolved).toEqual({
          sqlText:
            'SELECT "data" FROM "posts" WHERE "_id" = $1 AND "tenant_id" = $2 AND "is_deleted" = false LIMIT 1',
          params: ["post-1", "tenant-a"],
        });
      });

      it("resolves published tenant-scoped point read when requirePublished is true", () => {
        const resolved = resolvePointWireQuery(templates, "post-1" as DatabaseId, {
          tenantId: "tenant-a" as DatabaseId,
          requirePublished: true,
        });
        expect(resolved).toEqual({
          sqlText:
            'SELECT "data" FROM "posts" WHERE "_id" = $1 AND "status" IN (\'publish\', \'published\') AND "tenant_id" = $2 AND "is_deleted" = false LIMIT 1',
          params: ["post-1", "tenant-a"],
        });
      });

      it("resolves null-tenant point read when tenantId is explicitly null", () => {
        const resolved = resolvePointWireQuery(templates, "post-1" as DatabaseId, {
          tenantId: null,
        });
        expect(resolved).toEqual({
          sqlText:
            'SELECT "data" FROM "posts" WHERE "_id" = $1 AND "tenant_id" IS NULL AND "is_deleted" = false LIMIT 1',
          params: ["post-1"],
        });
      });

      it("returns null when requirePublished is requested on a table without status column", () => {
        const noStatusTemplates = buildPointWireSqlTemplates({
          selectPrefix: 'SELECT "data" FROM "logs"',
          idExpr: '"_id" = $1',
          tenantExpr: '"tenant_id" = $2',
          tenantColQuoted: '"tenant_id"',
          statusColQuoted: '"status"',
          hasStatusCol: false,
          delSuffix: "",
        });
        expect(
          resolvePointWireQuery(noStatusTemplates, "log-1" as DatabaseId, {
            requirePublished: true,
          }),
        ).toBeNull();
      });
    });

    describe("validateWireListInput", () => {
      const knownCols = new Set(["_id", "data", "status", "created_at", "title"]);
      const mockExecutor: WireColumnLookup = {
        getColumn: (_table: unknown, colName: string) => (knownCols.has(colName) ? {} : null),
      };

      it("adds deterministic _id tie-breaker with matching sort direction when sorting by a non-_id column", () => {
        const res = validateWireListInput(
          mockExecutor,
          {},
          { sortField: "created_at", sortDirection: "desc", limit: 25, offset: 10 },
          '"',
        );
        expect(res).not.toBeNull();
        expect(res?.orderClause).toBe('ORDER BY "created_at" DESC, "_id" DESC');
        expect(res?.limit).toBe(25);
        expect(res?.offset).toBe(10);
      });

      it("does not duplicate _id in ORDER BY when sorting directly by _id", () => {
        const res = validateWireListInput(
          mockExecutor,
          {},
          { sortField: "_id", sortDirection: "asc" },
          "`",
        );
        expect(res?.orderClause).toBe("ORDER BY `_id` ASC");
      });

      it("deduplicates projected fields, maps id -> _id, and prepends _id when missing", () => {
        const res = validateWireListInput(
          mockExecutor,
          {},
          { fields: ["title", "status", "title"] },
          '"',
        );
        expect(res?.isProjected).toBe(true);
        expect(res?.dedupedProjectedCols).toEqual(["_id", "title", "status"]);
      });

      it("rejects unsafe identifiers or unknown columns", () => {
        expect(
          validateWireListInput(mockExecutor, {}, { sortField: "created_at; DROP TABLE" }, '"'),
        ).toBeNull();
        expect(
          validateWireListInput(mockExecutor, {}, { fields: ["non_existent_col"] }, '"'),
        ).toBeNull();
        expect(validateWireListInput(mockExecutor, {}, { fields: ["data"] }, '"')).toBeNull();
      });
    });
  });
});
