/**
 * @file tests/unit/databases/postgresql-uuidv7-defaults.test.ts
 * @description Guards the PostgreSQL 18 `_id` defaults: compact UUIDv7 SQL
 * expressions in the shared schema spec, rendered boot DDL, and the Drizzle schema,
 * keeping the app's RFC 9562 UUIDv7 contract intact.
 *
 * Features:
 * - Shared spec PG `_id` default uses compact `replace(uuidv7()::text, '-', '')`
 * - Rendered PostgreSQL bootstrap DDL carries the UUIDv7 default and no pgcrypto dependency
 * - Every Drizzle PostgreSQL table `_id` default uses uuidv7(), never gen_random_uuid()
 * - Compact default shape passes the enterprise UUIDv7 `validateId` contract
 */

import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { PgTable } from "drizzle-orm/pg-core";
import { SYSTEM_SCHEMA, type TableSpec } from "@src/databases/system-schema-spec";
import { renderBootstrapStatements } from "@src/databases/core/system-schema-bootstrap";
import { validateId } from "@src/databases/core/query-primitives";
import * as pgSchema from "@src/databases/postgresql/schema";

const COMPACT_UUIDV7_DEFAULT = "replace(uuidv7()::text, '-', '')";

function sqlText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const chunks = (value as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .map((chunk) => {
      if (typeof chunk === "string") return chunk;
      if (!chunk || typeof chunk !== "object") return "";
      const rawValue = (chunk as { value?: unknown }).value;
      if (Array.isArray(rawValue)) return rawValue.join("");
      if (typeof rawValue === "string") return rawValue;
      return sqlText(chunk);
    })
    .join("");
}

function pgTableSpecs(): TableSpec[] {
  return SYSTEM_SCHEMA.filter(
    (item): item is TableSpec =>
      item.kind === "table" && item.columns.some((c) => c.name === "_id"),
  );
}

describe("PostgreSQL UUIDv7 _id defaults", () => {
  it("declares compact uuidv7() as the shared spec PostgreSQL _id default", () => {
    const specs = pgTableSpecs();
    expect(specs.length).toBeGreaterThanOrEqual(25);
    for (const spec of specs) {
      const idColumn = spec.columns.find((c) => c.name === "_id");
      const rawDefault = idColumn?.default;
      const pgDefault = typeof rawDefault === "string" ? rawDefault : rawDefault?.postgresql;
      expect(pgDefault, `${spec.name}._id default`).toBe(COMPACT_UUIDV7_DEFAULT);
    }
  });

  it("renders uuidv7() defaults in the PostgreSQL bootstrap DDL without pgcrypto", () => {
    const ddl = renderBootstrapStatements("postgresql").join("\n");
    expect(ddl).toContain(`DEFAULT ${COMPACT_UUIDV7_DEFAULT}`);
    expect(ddl).not.toContain("gen_random_uuid");
    expect(ddl).not.toContain("pgcrypto");
  });

  it("uses uuidv7() defaults on every Drizzle PostgreSQL table", () => {
    const tables: PgTable[] = [];
    for (const value of Object.values(pgSchema)) {
      if (
        typeof value === "object" &&
        value !== null &&
        Symbol.for("drizzle:IsDrizzleTable") in (value as object)
      ) {
        tables.push(value as unknown as PgTable);
      }
    }
    expect(tables.length).toBeGreaterThanOrEqual(25);
    for (const table of tables) {
      const config = getTableConfig(table);
      const idColumn = config.columns.find((column) => column.name === "_id");
      expect(idColumn, `${config.name}._id column`).toBeDefined();
      const defaultText = sqlText(idColumn?.default);
      expect(defaultText, `${config.name}._id default`).toContain("uuidv7()");
      expect(defaultText, `${config.name}._id default`).not.toContain("gen_random_uuid");
      expect(defaultText, `${config.name}._id default`).toContain("replace(");
    }
  });

  it("produces compact 32-hex UUIDv7 ids accepted by the enterprise validateId contract", () => {
    const dashedV7 = "01901234-5678-7abc-8def-0123456789ab";
    const compactV7 = dashedV7.replace(/-/g, "");
    expect(compactV7).toHaveLength(32);
    expect(validateId(compactV7)).toBe(true);
    expect(validateId(`${compactV7.slice(0, 12)}4${compactV7.slice(13)}`)).toBe(false);
  });
});
