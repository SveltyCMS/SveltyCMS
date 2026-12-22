/**
 * @file tests/unit/databases/mariadb-schema-sync.test.ts
 * @description Column-existence checks in provisioning must not use LIKE wildcards.
 *
 * ### Features:
 * - `foo_bar` is added even when a `fooXbar` column exists (LIKE `_` wildcard bug)
 * - existing exact `foo_bar` skips ALTER TABLE
 * - queries information_schema with bound table/column parameters
 */

import { describe, expect, it } from "vitest";
import { json, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import {
  provisionMariadbTable,
  type MariadbSchemaSyncContext,
} from "@src/databases/mariadb/schema-sync";
import type { SchemaData } from "@src/databases/core/schema-data";
import type { Table } from "drizzle-orm";

const TABLE_NAME = "collection_items";
const BASE_COLUMNS = [
  "_id",
  "tenantId",
  "status",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "createdAt",
  "updatedAt",
  "data",
  "collection",
  "slug",
  "locale",
  "publishedAt",
];

const itemsTable = mysqlTable(TABLE_NAME, {
  _id: varchar("_id", { length: 36 }).primaryKey(),
  data: json("data"),
});

interface RawCall {
  sqlText: string;
  params: unknown[];
}

function makeContext(initialColumns: string[]): {
  ctx: MariadbSchemaSyncContext;
  calls: RawCall[];
  columns: Set<string>;
} {
  const calls: RawCall[] = [];
  const columns = new Set(initialColumns);

  const execute = async (sqlText: string, params: unknown[] = []): Promise<unknown[]> => {
    calls.push({ sqlText, params });
    if (sqlText.startsWith("SELECT COLUMN_NAME FROM information_schema.COLUMNS")) {
      const [tableName, columnName] = params;
      if (tableName === TABLE_NAME && columns.has(String(columnName))) {
        return [{ COLUMN_NAME: columnName }];
      }
      return [];
    }
    const addMatch = /^ALTER TABLE `[^`]+` ADD COLUMN `([^`]+)`/.exec(sqlText);
    if (addMatch) {
      columns.add(addMatch[1]);
    }
    return [];
  };

  const ctx: MariadbSchemaSyncContext = {
    getTable: () => itemsTable as unknown as Table,
    raw: { execute },
    provisionedTables: new Set<string>(),
    materializedColumns: new Map<string, Map<string, string>>(),
    tableRegistry: new Map<string, Table>(),
    wrap: async <T>(op: () => Promise<T>): Promise<{ success: true; data: T }> => ({
      success: true,
      data: await op(),
    }),
  };
  return { ctx, calls, columns };
}

const schemaData = {
  _id: "items",
  fields: [{ label: "foo_bar", db_fieldName: "foo_bar", type: "string", indexed: true }],
} as unknown as SchemaData;

describe("provisionMariadbTable column existence check", () => {
  it("adds foo_bar even when fooXbar exists (no LIKE wildcard match)", async () => {
    const { ctx, calls } = makeContext([...BASE_COLUMNS, "fooXbar"]);

    await provisionMariadbTable(ctx, schemaData);

    const probe = calls.find((c) =>
      c.sqlText.startsWith("SELECT COLUMN_NAME FROM information_schema.COLUMNS"),
    );
    expect(probe).toBeDefined();
    expect(probe?.sqlText).toContain("TABLE_SCHEMA = DATABASE()");
    expect(probe?.sqlText).toContain("TABLE_NAME = ?");
    expect(probe?.sqlText).toContain("COLUMN_NAME = ?");
    expect(probe?.sqlText).not.toContain("LIKE");
    expect(calls.some((c) => c.params[0] === TABLE_NAME && c.params[1] === "foo_bar")).toBe(true);
    expect(
      calls.some((c) =>
        c.sqlText.startsWith(`ALTER TABLE \`${TABLE_NAME}\` ADD COLUMN \`foo_bar\``),
      ),
    ).toBe(true);
  });

  it("skips ALTER TABLE when the exact foo_bar column already exists", async () => {
    const { ctx, calls } = makeContext([...BASE_COLUMNS, "foo_bar"]);

    await provisionMariadbTable(ctx, schemaData);

    expect(
      calls.some((c) =>
        c.sqlText.startsWith(`ALTER TABLE \`${TABLE_NAME}\` ADD COLUMN \`foo_bar\``),
      ),
    ).toBe(false);
  });
});
