/**
 * @file src/services/security/audit-retention.ts
 * @description Retention and archival policy for the tamper-evident audit ledger.
 *
 * Audit rows are a compliance record and part of a SHA-256 hash chain, so retention
 * archives eligible entries to a signed export **before** any purge and refuses to
 * delete rows whose removal would make `AuditChainService.verifyChain()` report
 * tampering.
 *
 * Features:
 * - `AUDIT_RETENTION_DAYS` setting/env (private setting first, env fallback; default `0` = retain forever)
 * - `AUDIT_ARCHIVE_DIR` setting/env (default `logs/audit-archive`)
 * - Signed archive manifest via `buildSignedAuditExport()` written atomically (temp + rename)
 * - Archive-before-delete: any archive write failure aborts every purge in the sweep
 * - Chain-safe purge: only legacy unchained rows are deleted; chained rows stay intact
 * - Tenant-aware scoping (`tenantId` + `withSystemScope("scheduler")`)
 * - Skipped automatically during benchmark runs (`BENCHMARK=true`)
 */

import fsPromises from "node:fs/promises";
import path from "node:path";
import type { DatabaseId } from "@src/content/types";
import { getDb, isDbConnected } from "@src/databases/db";
import type {
  BaseQueryOptions,
  FindOptions,
  IDBAdapter,
  QueryFilter,
} from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import {
  buildSignedAuditExport,
  type AuditLogEntry,
  type SignedAuditExport,
} from "@src/services/security/audit-service";
import { dateToISODateString, nowISODateString } from "@utils/date";
import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";

export const AUDIT_RETENTION_DAYS_SETTING = "AUDIT_RETENTION_DAYS";
export const AUDIT_ARCHIVE_DIR_SETTING = "AUDIT_ARCHIVE_DIR";
export const DEFAULT_AUDIT_RETENTION_DAYS = 0;
export const DEFAULT_AUDIT_ARCHIVE_DIR = "logs/audit-archive";

const AUDIT_COLLECTION = "auditLogs";
const DEFAULT_ARCHIVE_LIMIT = 10_000;
const MS_PER_DAY = 86_400_000;

export interface AuditRetentionSweepOptions {
  db?: IDBAdapter;
  retentionDays?: number;
  archiveDir?: string;
  dryRun?: boolean;
  nowMs?: number;
  limitPerTenant?: number;
  /** Pre-resolved tenant scopes (used by the retention-sweep tenant iterator). */
  tenantScopes?: (DatabaseId | null)[];
}

export interface AuditRetentionSweepResult {
  skipped: boolean;
  reason?: string;
  retentionDays: number;
  archiveDir: string;
  tenantsProcessed: number;
  /** Audit entries exported to a signed archive file. */
  archivedEntries: number;
  /** Chain-safe legacy rows permanently removed after archiving. */
  purgedEntries: number;
  /** Archival rows retained because removing them would break chain verification. */
  retainedEntries: number;
  archiveFiles: string[];
  errors: string[];
}

export interface AuditRetentionArchiveMetadata {
  tenantId: string | null;
  retentionDays: number;
  cutoff: string;
  archivedAt: string;
}

export type AuditRetentionArchive = SignedAuditExport<AuditLogEntry> & {
  archive: AuditRetentionArchiveMetadata;
};

/** Private setting first, environment variable fallback. */
function readSettingOrEnv(key: string): string | undefined {
  try {
    const readPrivate = getPrivateSettingSync as unknown as (settingKey: string) => unknown;
    const value = readPrivate(key);
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  } catch (err) {
    logger.debug(`[AuditRetention] Private setting ${key} unavailable`, err);
  }
  const envValue = process.env[key];
  if (typeof envValue === "string" && envValue.trim() !== "") return envValue.trim();
  return undefined;
}

/** Parse a non-negative integer retention setting, falling back on empty/invalid input. */
export function parseAuditRetentionDays(
  raw: string | undefined,
  fallback: number = DEFAULT_AUDIT_RETENTION_DAYS,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function resolveAuditRetentionSettings(): {
  retentionDays: number;
  archiveDir: string;
} {
  const rawDays = readSettingOrEnv(AUDIT_RETENTION_DAYS_SETTING);
  const rawDir = readSettingOrEnv(AUDIT_ARCHIVE_DIR_SETTING);
  const retentionDays = parseAuditRetentionDays(rawDays, DEFAULT_AUDIT_RETENTION_DAYS);
  const archiveDir = path.resolve(process.cwd(), rawDir || DEFAULT_AUDIT_ARCHIVE_DIR);
  return { retentionDays, archiveDir };
}

async function resolveTenantScopes(db: IDBAdapter): Promise<(DatabaseId | null)[]> {
  if (!isMultiTenantEnabled()) {
    return [null];
  }
  try {
    const res = await db.system?.tenants?.list({ limit: 1000 });
    if (res?.success && Array.isArray(res.data) && res.data.length > 0) {
      const seen = new Set<string>();
      const scopes: DatabaseId[] = [];
      for (const tenant of res.data) {
        if (!tenant?._id) continue;
        const id = String(tenant._id);
        if (!seen.has(id)) {
          seen.add(id);
          scopes.push(tenant._id);
        }
      }
      if (scopes.length > 0) return scopes;
    }
  } catch (err) {
    logger.debug("[AuditRetention] Tenant listing fallback to null scope", err);
  }
  return [null];
}

/**
 * Legacy rows written before the audit chain existed carry neither a chain hash
 * (or its `hash` alias) nor a `previousHash`. `verifyChain()` skips such rows
 * only as a leading `unchainedPrefix`, so deleting them cannot break verification.
 */
function isLegacyUnchainedEntry(entry: AuditLogEntry): boolean {
  const record = entry as unknown as Record<string, unknown>;
  const hasChainHash = typeof record.chainHash === "string" && record.chainHash.length > 0;
  const hasHashAlias = typeof record.hash === "string" && record.hash.length > 0;
  const hasPreviousHash = typeof record.previousHash === "string" && record.previousHash.length > 0;
  return !hasChainHash && !hasHashAlias && !hasPreviousHash;
}

async function fetchEligibleAuditEntries(
  db: IDBAdapter,
  tenantId: DatabaseId | null,
  cutoffIso: string,
  limit: number,
  restrictTenant: boolean,
): Promise<AuditLogEntry[]> {
  const filter: Record<string, unknown> = { timestamp: { $lt: cutoffIso } };
  if (restrictTenant) filter.tenantId = tenantId;

  const queryOptions: Record<string, unknown> = {
    ...(restrictTenant && tenantId ? { tenantId } : withSystemScope("scheduler")),
    limit,
    sort: { timestamp: "asc", _id: "asc" },
  };

  const result = await db.crud.findMany<AuditLogEntry>(
    AUDIT_COLLECTION,
    filter as unknown as QueryFilter<AuditLogEntry>,
    queryOptions as unknown as FindOptions<AuditLogEntry>,
  );
  if (!result.success) {
    throw new Error(result.message || "audit retention query failed");
  }
  const rows = Array.isArray(result.data) ? result.data : [];
  if (!restrictTenant) return rows;
  return rows.filter((entry) => (entry.tenantId ?? null) === tenantId);
}

async function writeArchiveAtomically(filePath: string, contents: string): Promise<void> {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${generateUUID()}.tmp`;
  try {
    await fsPromises.writeFile(tempPath, contents, { encoding: "utf8", mode: 0o600 });
    await fsPromises.rename(tempPath, filePath);
  } catch (error) {
    await fsPromises.unlink(tempPath).catch((cleanupErr) => {
      logger.debug("[AuditRetention] Failed to remove partial archive temp file", cleanupErr);
    });
    throw error;
  }
}

function safeScopeLabel(tenantId: DatabaseId | null): string {
  return String(tenantId ?? "global").replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Archive eligible audit rows for the configured retention window and purge only
 * rows that are safe to delete without invalidating the hash chain.
 */
export async function sweepAuditRetention(
  options: AuditRetentionSweepOptions = {},
): Promise<AuditRetentionSweepResult> {
  const resolved = resolveAuditRetentionSettings();
  const retentionDays = options.retentionDays ?? resolved.retentionDays;
  const archiveDir = options.archiveDir ? path.resolve(options.archiveDir) : resolved.archiveDir;

  const result: AuditRetentionSweepResult = {
    skipped: false,
    retentionDays,
    archiveDir,
    tenantsProcessed: 0,
    archivedEntries: 0,
    purgedEntries: 0,
    retainedEntries: 0,
    archiveFiles: [],
    errors: [],
  };

  if (process.env.BENCHMARK === "true") {
    result.skipped = true;
    result.reason = "benchmark";
    return result;
  }

  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    result.skipped = true;
    result.reason = "disabled";
    return result;
  }

  const db = options.db ?? getDb();
  if (!db || (!options.db && !isDbConnected())) {
    result.skipped = true;
    result.reason = "db-unavailable";
    return result;
  }

  const dryRun = options.dryRun === true;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffIso = dateToISODateString(new Date(nowMs - retentionDays * MS_PER_DAY));
  const limit = Math.max(1, options.limitPerTenant ?? DEFAULT_ARCHIVE_LIMIT);
  const multiTenant = isMultiTenantEnabled();
  const scopes = options.tenantScopes ?? (await resolveTenantScopes(db));
  const stamp = dateToISODateString(new Date(nowMs)).replace(/[:.]/g, "-");

  const pending: { tenantId: DatabaseId | null; entries: AuditLogEntry[] }[] = [];
  let archiveFailed = false;

  // Phase 1: archive every eligible scope before touching any audit row.
  for (const tenantId of scopes) {
    result.tenantsProcessed++;
    const restrictTenant = tenantId !== null || multiTenant;
    try {
      const entries = await fetchEligibleAuditEntries(
        db,
        tenantId,
        cutoffIso,
        limit,
        restrictTenant,
      );
      if (entries.length === 0) continue;

      const archive: AuditRetentionArchive = {
        ...buildSignedAuditExport(entries),
        archive: {
          tenantId: tenantId ? String(tenantId) : null,
          retentionDays,
          cutoff: cutoffIso,
          archivedAt: nowISODateString(),
        },
      };
      const archiveFile = path.join(
        archiveDir,
        `audit-${safeScopeLabel(tenantId)}-${stamp}-${generateUUID()}.json`,
      );
      await writeArchiveAtomically(archiveFile, JSON.stringify(archive, null, 2));
      result.archiveFiles.push(archiveFile);
      result.archivedEntries += entries.length;
      pending.push({ tenantId, entries });
    } catch (error) {
      archiveFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[AuditRetention] Archive failed for tenant=${tenantId ?? "global"}; skipping all audit purges`,
        error,
      );
      result.errors.push(`audit-archive(${tenantId ?? "global"}): ${message}`);
    }
  }

  // Archive-before-delete contract: a failed archive leaves every audit row intact.
  // Dry-run archives (so operators can validate the manifest) but never deletes.
  if (archiveFailed || dryRun) {
    return result;
  }

  // Phase 2: delete only legacy unchained rows.
  //
  // `AuditChainService.verifyChain()` anchors each tenant walk at `GENESIS_HASH`
  // (`expectedPreviousHash = GENESIS_HASH`) and requires every remaining row's
  // `previousHash` to match. Deleting a chained prefix leaves the next row pointing
  // at the archived row's `chainHash` — verification would report a `previousHash
  // mismatch` tamper verdict. Deleting the tail removes the checkpoint/anchor head.
  // Neither is acceptable for an immutable ledger, so chained rows are archived and
  // retained; only the legacy unchained prefix is safe to purge.
  for (const { tenantId, entries } of pending) {
    const legacyIds: DatabaseId[] = [];
    for (const entry of entries) {
      if (!entry?._id) continue;
      if (isLegacyUnchainedEntry(entry)) legacyIds.push(entry._id);
    }
    result.retainedEntries += entries.length - legacyIds.length;
    if (legacyIds.length === 0) continue;

    try {
      const deleteOptions = {
        permanent: true,
        ...(tenantId ? { tenantId } : withSystemScope("scheduler")),
      } as unknown as BaseQueryOptions & { permanent?: boolean };
      const deleted = await db.crud.deleteMany<AuditLogEntry>(
        AUDIT_COLLECTION,
        {
          _id: { $in: legacyIds },
          timestamp: { $lt: cutoffIso },
        } as unknown as QueryFilter<AuditLogEntry>,
        deleteOptions,
      );
      if (!deleted.success) {
        throw new Error(deleted.message || "audit retention delete failed");
      }
      const deletedCount =
        typeof deleted.data?.deletedCount === "number"
          ? deleted.data.deletedCount
          : legacyIds.length;
      result.purgedEntries += deletedCount;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`[AuditRetention] Purge failed for tenant=${tenantId ?? "global"}`, error);
      result.errors.push(`audit-purge(${tenantId ?? "global"}): ${message}`);
    }
  }

  return result;
}
