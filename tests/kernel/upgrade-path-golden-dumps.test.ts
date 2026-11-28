/**
 * @file tests/kernel/upgrade-path-golden-dumps.test.ts
 * @description Pillar 2 (Frozen Upgrade-Path Golden Dumps) Kernel Test Suite.
 * Loads a frozen v0.16 legacy SQLite schema + seed rows snapshot into a fresh `:memory:`
 * SQLite database, executes the real `SQLiteAdapter` provisioning and collection migration
 * paths, and verifies zero data loss, schema/index evolution, idempotency, and v0.17
 * golden snapshot SHA-256 integrity.
 *
 * Features:
 * - Loads frozen `tests/fixtures/upgrade-dumps/v0.16-legacy-snapshot.json` into `:memory:` SQLite
 * - Runs real `adapter.provision()` (`bootstrapSystemSchema`) + `adapter.createModel()`
 * - Verifies all legacy rows survive intact with matching SHA-256 content checksums
 * - Verifies newly added columns, defaults, and composite indexes are applied cleanly
 * - Verifies re-running provisioning and collection migration is 100% idempotent
 * - Validates `tests/fixtures/upgrade-dumps/v0.17-current-snapshot.json` SHA-256 manifest
 *   and fails closed on single-byte tamper
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { bootstrapSystemSchema } from "@src/databases/core/system-schema-bootstrap";
import {
  buildCanonicalArticlesSchema,
  computeRowChecksum,
  verifyUpgradeSnapshotIntegrity,
  type SnapshotRow,
  type SqlPrimitive,
  type UpgradeDumpSnapshot,
} from "../../scripts/test/snapshot-upgrade-fixture";

const FIXTURES_DIR = path.resolve(process.cwd(), "tests", "fixtures", "upgrade-dumps");
const V016_SNAPSHOT_PATH = path.join(FIXTURES_DIR, "v0.16-legacy-snapshot.json");
const V017_SNAPSHOT_PATH = path.join(FIXTURES_DIR, "v0.17-current-snapshot.json");

type ProvisionableSqliteAdapter = SQLiteAdapter & {
  provision: () => Promise<void>;
  sqlite: unknown;
};

function loadSnapshot(filePath: string): UpgradeDumpSnapshot {
  return JSON.parse(readFileSync(filePath, "utf8")) as UpgradeDumpSnapshot;
}

/** Loads a frozen snapshot's legacy DDL, legacy indexes, and seed rows into a raw SQLite adapter. */
async function hydrateLegacySnapshot(
  adapter: SQLiteAdapter,
  snapshot: UpgradeDumpSnapshot,
): Promise<void> {
  for (const table of snapshot.tables) {
    await adapter.raw.execute(table.createSql);
    for (const idx of table.indexes) {
      await adapter.raw.execute(idx.sql);
    }
  }

  for (const [tableName, rows] of Object.entries(snapshot.seedRows)) {
    for (const row of rows) {
      const cols = Object.keys(row);
      const colList = cols.map((c) => `"${c}"`).join(", ");
      const placeholders = cols.map(() => "?").join(", ");
      const values = cols.map((c) => row[c]);
      await adapter.raw.execute(
        `INSERT INTO "${tableName}" (${colList}) VALUES (${placeholders})`,
        values,
      );
    }
  }
}

async function listTableColumns(adapter: SQLiteAdapter, tableName: string): Promise<string[]> {
  const rows = (await adapter.raw.execute(
    `SELECT name FROM pragma_table_info('${tableName}') ORDER BY cid ASC`,
  )) as Array<{ name: string }>;
  return rows.map((r) => String(r.name));
}

async function listTableIndexes(adapter: SQLiteAdapter, tableName: string): Promise<string[]> {
  const rows = (await adapter.raw.execute(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name ASC`,
    [tableName],
  )) as Array<{ name: string }>;
  return rows.map((r) => String(r.name));
}

/**
 * Projects a post-migration SQLite row back to its original legacy column set
 * so its SHA-256 content checksum can be compared byte-for-byte against the frozen manifest.
 */
function projectLegacyColumns(
  row: Record<string, unknown>,
  legacyColumns: readonly string[],
): SnapshotRow {
  const projected: SnapshotRow = {};
  for (const col of legacyColumns) {
    const val = row[col];
    projected[col] = (val === undefined ? null : val) as SqlPrimitive;
  }
  return projected;
}

describe("Kernel Pillar 2: Frozen Upgrade-Path Golden Dumps (v0.16 → v0.17)", () => {
  const v016Snapshot = loadSnapshot(V016_SNAPSHOT_PATH);
  const v017Snapshot = loadSnapshot(V017_SNAPSHOT_PATH);

  let adapter: SQLiteAdapter;

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);

    // 1. Hydrate the frozen v0.16 legacy schema + seed rows BEFORE provisioning
    await hydrateLegacySnapshot(adapter, v016Snapshot);

    // 2. Run the real SveltyCMS boot provisioning + collection migration path
    await (adapter as unknown as ProvisionableSqliteAdapter).provision();
    await adapter.createModel(buildCanonicalArticlesSchema(), true);
  });

  afterAll(async () => {
    await adapter?.disconnect();
  });

  it("verifies frozen v0.16 legacy snapshot integrity manifest before upgrade", () => {
    const verification = verifyUpgradeSnapshotIntegrity(v016Snapshot);
    expect(verification.valid).toBe(true);
    expect(verification.errors).toEqual([]);
  });

  it("preserves 100% of legacy v0.16 rows with zero data loss and matching content checksums", async () => {
    for (const [tableName, legacyRows] of Object.entries(v016Snapshot.seedRows)) {
      const migratedRows = (await adapter.raw.execute(
        `SELECT * FROM "${tableName}" ORDER BY "_id" ASC`,
      )) as Array<Record<string, unknown>>;

      expect(migratedRows).toHaveLength(legacyRows.length);

      const expectedChecksums = v016Snapshot.integrity.rowChecksums[tableName] ?? {};
      for (const legacyRow of legacyRows) {
        const rowId = String(legacyRow._id);
        const migrated = migratedRows.find((r) => String(r._id) === rowId);
        expect(migrated, `Missing migrated row ${tableName}[${rowId}]`).toBeDefined();

        const projected = projectLegacyColumns(migrated!, Object.keys(legacyRow));
        expect(computeRowChecksum(projected)).toBe(expectedChecksums[rowId]);
      }
    }
  });

  it("applies new columns, defaults, and composite indexes cleanly on upgraded tables", async () => {
    // 1. System tables gained newer columns via bootstrapSystemSchema column reconciliation
    const authUserCols = await listTableColumns(adapter, "auth_users");
    expect(authUserCols).toEqual(
      expect.arrayContaining(["failedAttempts", "lockoutUntil", "authenticators"]),
    );

    const roleCols = await listTableColumns(adapter, "roles");
    expect(roleCols).toEqual(expect.arrayContaining(["mfaRequired", "icon", "color"]));

    const contentNodeCols = await listTableColumns(adapter, "content_nodes");
    expect(contentNodeCols).toEqual(
      expect.arrayContaining(["source", "isDeleted", "deletedAt", "publishedAt"]),
    );

    // Verify defaults on upgraded legacy rows
    const upgradedUsers = (await adapter.raw.execute(
      `SELECT "_id", "failedAttempts" FROM "auth_users" ORDER BY "_id" ASC`,
    )) as Array<{ _id: string; failedAttempts: number }>;
    expect(upgradedUsers.every((u) => u.failedAttempts === 0)).toBe(true);

    const upgradedNodes = (await adapter.raw.execute(
      `SELECT "_id", "source", "isDeleted" FROM "content_nodes" ORDER BY "_id" ASC`,
    )) as Array<{ _id: string; source: string; isDeleted: number }>;
    expect(upgradedNodes.every((n) => n.source === "filesystem" && n.isDeleted === 0)).toBe(true);

    // 2. Dynamic collection table gained soft-delete + publishing columns and new composite indexes
    const articleCols = await listTableColumns(adapter, "collection_articles");
    expect(articleCols).toEqual(
      expect.arrayContaining(["deletedAt", "deletedBy", "publishedAt", "locale"]),
    );

    const articleIndexes = await listTableIndexes(adapter, "collection_articles");
    expect(articleIndexes).toEqual(
      expect.arrayContaining([
        "collection_articles_tenant_status_updated_id",
        "collection_articles_tenant_updated_id",
      ]),
    );
    // Legacy superseded index MUST be cleaned up
    expect(articleIndexes).not.toContain("collection_articles_tenant_status_updated");
  });

  it("is 100% idempotent when re-running system bootstrap and collection migration", async () => {
    const rawSqlite = (adapter as unknown as ProvisionableSqliteAdapter).sqlite;

    // Re-run system bootstrap directly + force collection re-provisioning
    const bootstrapRes = await bootstrapSystemSchema("sqlite", rawSqlite);
    expect(bootstrapRes.success).toBe(true);

    await adapter.createModel(buildCanonicalArticlesSchema(), true);

    // Row counts and legacy content checksums MUST remain identical with zero duplicates
    for (const [tableName, legacyRows] of Object.entries(v016Snapshot.seedRows)) {
      const rowsAfterRerun = (await adapter.raw.execute(
        `SELECT * FROM "${tableName}" ORDER BY "_id" ASC`,
      )) as Array<Record<string, unknown>>;
      expect(rowsAfterRerun).toHaveLength(legacyRows.length);

      const expectedChecksums = v016Snapshot.integrity.rowChecksums[tableName] ?? {};
      for (const legacyRow of legacyRows) {
        const rowId = String(legacyRow._id);
        const migrated = rowsAfterRerun.find((r) => String(r._id) === rowId);
        expect(migrated).toBeDefined();
        const projected = projectLegacyColumns(migrated!, Object.keys(legacyRow));
        expect(computeRowChecksum(projected)).toBe(expectedChecksums[rowId]);
      }
    }
  });

  it("validates frozen v0.17 current snapshot SHA-256 integrity manifest and fails closed on tamper", () => {
    const verification = verifyUpgradeSnapshotIntegrity(v017Snapshot);
    expect(verification.valid).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(v017Snapshot.cmsVersion).toBe("0.17.0");
    expect(v017Snapshot.tables.map((t) => t.name)).toEqual([
      "auth_users",
      "roles",
      "content_nodes",
      "system_preferences",
      "content_revisions",
      "collection_articles",
    ]);

    // Single-byte tamper MUST fail closed
    const tampered: UpgradeDumpSnapshot = {
      ...v017Snapshot,
      description: `${v017Snapshot.description} `,
    };
    const tamperedResult = verifyUpgradeSnapshotIntegrity(tampered);
    expect(tamperedResult.valid).toBe(false);
    expect(tamperedResult.errors.length).toBeGreaterThan(0);
  });
});
