/**
 * @file tests/unit/databases/system-tables-parity.test.ts
 * @description Single-source-of-truth contract for system tables across SQL adapters.
 *
 * Features:
 * - Verifies `SYSTEM_TABLE_NAMES` derives every `kind: "table"` from `SYSTEM_SCHEMA`
 * - Verifies PostgreSQL, MariaDB, and SQLite Drizzle schemas agree on core system tables
 *   and every declared Drizzle table is present in `SYSTEM_TABLE_NAMES`
 * - Prevents adapters from drifting back to hand-maintained `SYSTEM_TABLES` lists
 */

import { describe, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SYSTEM_SCHEMA,
  SYSTEM_TABLE_NAMES,
  SYSTEM_TABLE_SQL_LIST,
} from "@src/databases/system-schema-spec";
import { schema as pgSchema } from "@src/databases/postgresql/schema";
import { schema as mariaSchema } from "@src/databases/mariadb/schema";
import { schema as sqliteSchema } from "@src/databases/sqlite/schema";

function drizzleTableNames(schemaObj: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const table of Object.values(schemaObj)) {
    const name = getTableName(table as Parameters<typeof getTableName>[0]);
    if (name) names.add(name.toLowerCase());
  }
  return names;
}

describe("SYSTEM_TABLE_NAMES single source of truth", () => {
  it("contains every table declared in SYSTEM_SCHEMA and precomputes safe SQL literals", () => {
    const expected = SYSTEM_SCHEMA.filter((item) => item.kind === "table").map((t) =>
      t.name.toLowerCase(),
    );
    expect(expected.length).toBeGreaterThanOrEqual(25);
    expect([...SYSTEM_TABLE_NAMES].sort()).toEqual([...new Set(expected)].sort());

    for (const table of SYSTEM_TABLE_NAMES) {
      expect(table).toMatch(/^[a-z0-9_]+$/);
      expect(SYSTEM_TABLE_SQL_LIST).toContain(`'${table}'`);
    }
  });

  it("covers every Drizzle system table across PostgreSQL, MariaDB, and SQLite with parity", () => {
    const pgTables = drizzleTableNames(pgSchema);
    const mariaTables = drizzleTableNames(mariaSchema);
    const sqliteTables = drizzleTableNames(sqliteSchema);

    // Every Drizzle-declared table on every engine MUST be protected by SYSTEM_TABLE_NAMES
    // so clearDatabase() truncates instead of dropping it.
    for (const [dialect, tables] of [
      ["postgresql", pgTables],
      ["mariadb", mariaTables],
      ["sqlite", sqliteTables],
    ] as const) {
      const missing = [...tables].filter((t) => !SYSTEM_TABLE_NAMES.has(t));
      expect(missing, `${dialect} tables missing from SYSTEM_TABLE_NAMES`).toEqual([]);
    }

    // Core Drizzle schemas must stay structurally symmetric across all 3 SQL dialects.
    expect([...pgTables].sort()).toEqual([...mariaTables].sort());
    const sqliteOnly = [...sqliteTables].filter((t) => !pgTables.has(t));
    // `404_logs` is declared in SQLite Drizzle schema and provisioned via SYSTEM_SCHEMA on PG/MariaDB.
    expect(sqliteOnly.filter((t) => t !== "404_logs")).toEqual([]);
    const pgOnly = [...pgTables].filter((t) => !sqliteTables.has(t));
    expect(pgOnly).toEqual([]);
  });

  it("has no hand-maintained SYSTEM_TABLES copies left in SQL adapters", () => {
    const root = process.cwd();
    for (const relPath of [
      "src/databases/postgresql/postgres-adapter.ts",
      "src/databases/sqlite/sqlite-adapter.ts",
      "src/databases/core/collection-module.ts",
    ]) {
      const source = readFileSync(join(root, relPath), "utf8");
      expect(source, `${relPath} should import SYSTEM_TABLE_NAMES/SQL_LIST`).toMatch(
        /SYSTEM_TABLE_(NAMES|SQL_LIST)/,
      );
      expect(source, `${relPath} must not re-declare a local SYSTEM_TABLES list`).not.toMatch(
        /const\s+(SYSTEM_TABLES|systemTables)\s*=/,
      );
    }
  });
});
