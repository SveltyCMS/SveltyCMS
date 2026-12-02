/**
 * @file tests/unit/databases/messages-dedupe-index.test.ts
 * @description `messages` must enforce at-most-one row per (tenant, dedupeKey).
 *
 * `deliver()` de-dupes with a read followed by an insert, which is not atomic:
 * two concurrent callers can both see "no fresh row" and both insert, so the
 * reviewer gets the same announcement twice. The fix is a constraint, not a
 * longer read — the loser of the race fails the insert and reuses the winner
 * (see `deliver()`'s settleDedupeRace).
 *
 * The index must exist on all three engines, and `dedupeKey IS NULL` rows must
 * stay unaffected (ordinary messages carry no dedupe key):
 * - PostgreSQL: UNIQUE … NULLS NOT DISTINCT WHERE "dedupeKey" IS NOT NULL, so a
 *   NULL tenantId (single-tenant mode) collides too;
 * - SQLite: two partial unique indexes (NULL tenant / tenant), mirroring the
 *   auth_users email precedent;
 * - MariaDB: a composite UNIQUE index (no partial indexes, no NULLS NOT
 *   DISTINCT on that engine).
 *
 * Also: the `metadata` column has ONE nullability across the engines.
 */

import { describe, expect, it } from "vitest";

import {
  renderBootstrapStatements,
  renderSqliteBatch,
} from "@src/databases/core/system-schema-bootstrap";

const sqlite = renderSqliteBatch();
const postgres = renderBootstrapStatements("postgresql").join("\n");
const mariadb = renderBootstrapStatements("mariadb").join("\n");

describe("messages dedupe uniqueness", () => {
  it("creates a NULLS NOT DISTINCT partial unique index on PostgreSQL", () => {
    expect(postgres).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "messages_dedupe_unique_idx" ON "messages" ("tenantId", "dedupeKey") NULLS NOT DISTINCT WHERE "dedupeKey" IS NOT NULL',
    );
  });

  it("creates the composite unique index on MariaDB", () => {
    expect(mariadb).toContain("UNIQUE INDEX messages_dedupe_unique_idx (tenantId, dedupeKey)");
    expect(mariadb).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe_unique_idx ON messages (tenantId, dedupeKey)",
    );
  });

  it("creates both partial unique indexes on SQLite, after collapsing legacy duplicates", () => {
    expect(sqlite).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_dedupe_global" ON "messages" ("dedupeKey") WHERE "dedupeKey" IS NOT NULL AND "tenantId" IS NULL',
    );
    expect(sqlite).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_dedupe_tenant" ON "messages" ("tenantId", "dedupeKey") WHERE "dedupeKey" IS NOT NULL AND "tenantId" IS NOT NULL',
    );
    // A row written by the old find-then-insert race would make the CREATE fail
    // and abort the whole SQLite batch, so the dedupe runs before the indexes.
    const dedupeAt = sqlite.indexOf('DELETE FROM "messages" WHERE "dedupeKey" IS NOT NULL');
    expect(dedupeAt).toBeGreaterThan(-1);
    expect(dedupeAt).toBeLessThan(sqlite.indexOf('"idx_messages_dedupe_global"'));
    expect(dedupeAt).toBeLessThan(sqlite.indexOf('"idx_messages_dedupe_tenant"'));
  });

  it("declares metadata NOT NULL on every engine", () => {
    expect(postgres).toContain(`"metadata" JSONB NOT NULL DEFAULT '{}'`);
    expect(mariadb).toContain("metadata JSON NOT NULL");
    expect(sqlite).toContain(`"metadata" TEXT NOT NULL DEFAULT '{}'`);
  });
});
