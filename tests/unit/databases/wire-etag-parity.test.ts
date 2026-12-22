/**
 * @file tests/unit/databases/wire-etag-parity.test.ts
 * @description Cross-dialect point-read ETag contract for optimistic locking.
 *
 * The point wire stream is the hot read lane that answers `GET …/<id>`, and its
 * ETag is what an HTTP client echoes back in `If-Match`. It must therefore be
 * the *same token* the write path compares against, independent of the host
 * timezone, the connection's DATETIME parsing, or the session `time_zone`.
 *
 * Dialect divergence pinned here:
 * - MariaDB renders the canonical UTC wall clock inside SQL
 *   (`DATE_FORMAT` + `MICROSECOND`) instead of the bare `updatedAt` column,
 *   which let mysql2 build a JS `Date` in the process timezone (host-timezone
 *   offset produced `409 VERSION_CONFLICT` on unchanged PATCHes).
 * - PostgreSQL selects the raw `"updatedAt" AS updated_at` column (no
 *   `to_char` compute overhead) and accepts both ISO strings and driver-hydrated
 *   `Date` objects.
 *
 * Features:
 * - divergent SQL rendering per dialect (MariaDB DATE_FORMAT/MICROSECOND vs PG raw column)
 * - ETag matches the write-path row version for `Date` and string inputs
 * - PostgreSQL driver `Date` hydration
 * - missing-row result without inventing a version
 */

import { describe, expect, it } from "vitest";
import { MariadbWireStreamEngine } from "@src/databases/mariadb/mariadb-wire-stream";
import { PostgresWireStreamEngine } from "@src/databases/postgresql/postgresql-wire-stream";
import type { DatabaseId } from "@src/databases/db-interface";
import { matchesVersion, versionTokenString } from "@utils/optimistic-lock";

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
