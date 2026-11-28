/**
 * @file scripts/test/snapshot-upgrade-fixture.ts
 * @description Reusable CLI and helper module for freezing SveltyCMS golden SQLite
 * upgrade-path fixture snapshots (`tests/fixtures/upgrade-dumps/*.json`).
 *
 * Features:
 * - Boots a hermetic `:memory:` SQLiteAdapter (zero live config/database access)
 * - Introspects provisioned system tables, columns, and indexes
 * - Seeds deterministic canonical rows across auth, roles, content, preferences, revisions, and collections
 * - Computes canonical SHA-256 integrity manifests (payload + per-table row checksums)
 * - Reusable for future minor releases (`v0.18`, `v1.0`, etc.) via `--version` and `--out`
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { createChecksum, verifyChecksum } from "@utils/security/checksum";
import { StatusTypes, type Schema } from "@src/content/types";

export type SqlPrimitive = string | number | boolean | null;
export type SnapshotRow = Record<string, SqlPrimitive>;

export interface UpgradeDumpTableSchema {
  name: string;
  createSql: string;
  columns: string[];
  indexes: Array<{ name: string; sql: string }>;
}

export interface UpgradeDumpIntegrity {
  algorithm: "sha256";
  payloadSha256: string;
  tableRowCounts: Record<string, number>;
  rowChecksums: Record<string, Record<string, string>>;
}

export interface UpgradeDumpPayload {
  schemaVersion: number;
  cmsVersion: string;
  snapshotId: string;
  dialect: "sqlite";
  frozenAt: string;
  description: string;
  tables: UpgradeDumpTableSchema[];
  seedRows: Record<string, SnapshotRow[]>;
}

export interface UpgradeDumpSnapshot extends UpgradeDumpPayload {
  integrity: UpgradeDumpIntegrity;
}

export interface UpgradeDumpVerificationResult {
  valid: boolean;
  errors: string[];
}

/** Canonical `articles` collection schema used across upgrade-path golden snapshots. */
export function buildCanonicalArticlesSchema(): Schema {
  return {
    _id: "articles",
    name: "articles",
    slug: "articles",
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

/** Deterministic key-sorted projection of a row for stable SHA-256 checksums. */
export function canonicalizeRow(row: SnapshotRow): Record<string, SqlPrimitive> {
  const sorted: Record<string, SqlPrimitive> = {};
  for (const key of Object.keys(row).sort()) {
    sorted[key] = row[key];
  }
  return sorted;
}

/** Computes a SHA-256 checksum over a single row's canonical key-sorted fields. */
export function computeRowChecksum(row: SnapshotRow): string {
  return createChecksum(canonicalizeRow(row), "sha256");
}

/** Computes the full SHA-256 integrity manifest for an upgrade dump payload. */
export function computeUpgradeSnapshotIntegrity(payload: UpgradeDumpPayload): UpgradeDumpIntegrity {
  const tableRowCounts: Record<string, number> = {};
  const rowChecksums: Record<string, Record<string, string>> = {};

  for (const tableName of Object.keys(payload.seedRows).sort()) {
    const rows = payload.seedRows[tableName] ?? [];
    tableRowCounts[tableName] = rows.length;
    const checksumsForTable: Record<string, string> = {};
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const rowKey = typeof row._id === "string" && row._id.length > 0 ? row._id : `row_${index}`;
      checksumsForTable[rowKey] = computeRowChecksum(row);
    }
    rowChecksums[tableName] = checksumsForTable;
  }

  return {
    algorithm: "sha256",
    payloadSha256: createChecksum(payload, "sha256"),
    tableRowCounts,
    rowChecksums,
  };
}

/** Verifies a frozen upgrade snapshot against its embedded SHA-256 integrity manifest. */
export function verifyUpgradeSnapshotIntegrity(
  snapshot: UpgradeDumpSnapshot,
): UpgradeDumpVerificationResult {
  const errors: string[] = [];
  if (!snapshot.integrity || snapshot.integrity.algorithm !== "sha256") {
    return {
      valid: false,
      errors: ["Missing or unsupported integrity algorithm (expected sha256)"],
    };
  }

  const { integrity, ...payload } = snapshot;

  if (!verifyChecksum(integrity.payloadSha256, payload)) {
    errors.push("Top-level payloadSha256 mismatch (snapshot tampered or corrupted)");
  }

  const expected = computeUpgradeSnapshotIntegrity(payload);
  for (const [tableName, expectedCount] of Object.entries(expected.tableRowCounts)) {
    const actualCount = integrity.tableRowCounts[tableName];
    if (actualCount !== expectedCount) {
      errors.push(
        `Row count mismatch for table "${tableName}": manifest=${String(actualCount)} actual=${String(expectedCount)}`,
      );
    }
  }

  for (const [tableName, expectedMap] of Object.entries(expected.rowChecksums)) {
    const manifestMap = integrity.rowChecksums[tableName] ?? {};
    for (const [rowId, expectedHash] of Object.entries(expectedMap)) {
      if (manifestMap[rowId] !== expectedHash) {
        errors.push(`Row checksum mismatch for ${tableName}[${rowId}]`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

type ProvisionableSqliteAdapter = SQLiteAdapter & { provision: () => Promise<void> };

const SNAPSHOT_TABLES = [
  "auth_users",
  "roles",
  "content_nodes",
  "system_preferences",
  "content_revisions",
  "collection_articles",
] as const;

/**
 * Boots a fresh `:memory:` SQLite database, provisions the current schema,
 * introspects tables/columns/indexes, and returns a frozen snapshot with SHA-256 integrity.
 */
export async function buildCurrentUpgradeSnapshot(options: {
  cmsVersion: string;
  snapshotId?: string;
  frozenAt?: string;
  description?: string;
}): Promise<UpgradeDumpSnapshot> {
  const frozenAt = options.frozenAt ?? "2026-04-01T00:00:00.000Z";
  const snapshotId =
    options.snapshotId ?? `v${options.cmsVersion.replace(/^v/i, "")}-current-snapshot`;
  const description =
    options.description ??
    `Frozen SveltyCMS ${options.cmsVersion} SQLite golden upgrade-path snapshot.`;

  const adapter = new SQLiteAdapter();
  const conn = await adapter.connect(":memory:");
  if (!conn.success) {
    throw new Error(`Failed to connect :memory: SQLite: ${conn.message ?? "unknown error"}`);
  }

  try {
    await (adapter as unknown as ProvisionableSqliteAdapter).provision();
    await adapter.createModel(buildCanonicalArticlesSchema(), true);

    const tables: UpgradeDumpTableSchema[] = [];
    for (const tableName of SNAPSHOT_TABLES) {
      const tableMeta = (await adapter.raw.execute(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [tableName],
      )) as Array<{ sql: string | null }>;
      const createSql = tableMeta[0]?.sql ?? "";

      const colInfo = (await adapter.raw.execute(
        `SELECT name FROM pragma_table_info('${tableName}') ORDER BY cid ASC`,
      )) as Array<{ name: string }>;
      const columns = colInfo.map((c) => String(c.name));

      const idxMeta = (await adapter.raw.execute(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name ASC`,
        [tableName],
      )) as Array<{ name: string; sql: string }>;

      tables.push({
        name: tableName,
        createSql,
        columns,
        indexes: idxMeta.map((i) => ({ name: String(i.name), sql: String(i.sql) })),
      });
    }

    const baseTs = Date.parse(frozenAt);
    const seedRows: Record<string, SnapshotRow[]> = {
      auth_users: [
        {
          _id: "user-current-admin-01",
          email: "admin@svelty.test",
          username: "admin",
          role: "admin",
          isAdmin: 1,
          emailVerified: 1,
          blocked: 0,
          isRegistered: 1,
          is2FAEnabled: 0,
          failedAttempts: 0,
          roleIds: JSON.stringify(["role-current-admin"]),
          tenantId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
        },
      ],
      roles: [
        {
          _id: "role-current-admin",
          name: "Administrator",
          description: "Full system administrator role",
          permissions: JSON.stringify(["*"]),
          isAdmin: 1,
          mfaRequired: 0,
          icon: "mdi:shield-crown",
          color: "primary",
          tenantId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
        },
      ],
      content_nodes: [
        {
          _id: "articles",
          path: "/articles",
          parentId: null,
          nodeType: "collection",
          status: StatusTypes.publish,
          name: "Articles",
          slug: "articles",
          position: 0,
          isPublished: 1,
          isDeleted: 0,
          source: "filesystem",
          tenantId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
        },
      ],
      system_preferences: [
        {
          _id: "pref-current-site-01",
          key: "site.defaultLanguage",
          value: JSON.stringify("en"),
          scope: "system",
          userId: null,
          tenantId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
        },
      ],
      content_revisions: [
        {
          _id: "rev-current-001",
          contentId: "article-current-001",
          data: JSON.stringify({
            title: "Golden v0.17 Canonical Article",
            slug: "golden-v017-article",
            body: "Verified canonical body for current release snapshot.",
          }),
          version: 1,
          commitMessage: "Initial golden snapshot revision",
          authorId: "user-current-admin-01",
          tenantId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
        },
      ],
      collection_articles: [
        {
          _id: "article-current-001",
          tenantId: null,
          collection: "articles",
          slug: "golden-v017-article",
          locale: "en",
          status: StatusTypes.publish,
          publishedAt: baseTs,
          isDeleted: 0,
          deletedAt: null,
          deletedBy: null,
          createdAt: baseTs,
          updatedAt: baseTs,
          data: JSON.stringify({
            title: "Golden v0.17 Canonical Article",
            body: "Verified canonical body for current release snapshot.",
            slug: "golden-v017-article",
            syncId: "sync-v017-001",
            metadata: { release: options.cmsVersion, verified: true },
          }),
        },
      ],
    };

    const payload: UpgradeDumpPayload = {
      schemaVersion: 2,
      cmsVersion: options.cmsVersion,
      snapshotId,
      dialect: "sqlite",
      frozenAt,
      description,
      tables,
      seedRows,
    };

    return {
      ...payload,
      integrity: computeUpgradeSnapshotIntegrity(payload),
    };
  } finally {
    await adapter.disconnect();
  }
}

function parseCliArgs(argv: string[]): { version: string; outPath: string } {
  let version = "0.17.0";
  let outPath = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      version = argv[++i].replace(/^v/i, "");
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    }
  }

  const shortVer = version.split(".").slice(0, 2).join(".");
  if (!outPath) {
    outPath = path.resolve(
      process.cwd(),
      "tests",
      "fixtures",
      "upgrade-dumps",
      `v${shortVer}-current-snapshot.json`,
    );
  }
  return { version, outPath };
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const { version, outPath } = parseCliArgs(process.argv.slice(2));
  const snapshot = await buildCurrentUpgradeSnapshot({ cmsVersion: version });
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  process.stdout.write(
    `Wrote frozen upgrade snapshot ${snapshot.snapshotId} (${snapshot.tables.length} tables, sha256=${snapshot.integrity.payloadSha256}) -> ${outPath}\n`,
  );
}
