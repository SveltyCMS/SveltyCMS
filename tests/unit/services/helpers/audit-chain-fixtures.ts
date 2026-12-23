/**
 * @file tests/unit/services/helpers/audit-chain-fixtures.ts
 * @description Shared mock-adapter access and row builders for the audit chain suites.
 *
 * Features:
 * - typed access to the global `mockDbAdapter` installed by the unit setup
 * - a timestamp-sorted `findMany` double matching the verifier's query
 * - deterministic preference doubles and a stored audit-entry builder
 */

import { vi } from "vitest";
import type { ChainedAuditEntry } from "@src/services/audit-chain";

export type AuditRow = Record<string, unknown>;

export interface AuditMockDb {
  system: {
    preferences: {
      get(key: string, tenantId?: string | null): Promise<unknown>;
      set(...args: unknown[]): Promise<unknown>;
    };
  };
  crud: {
    findMany(collection: string, filter?: unknown, options?: unknown): Promise<unknown>;
    insertMany(collection: string, entries: unknown[]): Promise<unknown>;
    insert(collection: string, entry: unknown): Promise<unknown>;
  };
}

/** The global mock adapter object that `audit-chain`/`audit-service` import. */
export function auditMockDb(): AuditMockDb {
  return (globalThis as Record<string, unknown>).mockDbAdapter as AuditMockDb;
}

/** Reset the preference reads/writes to a clean, empty checkpoint state. */
export function resetAuditPreferences(data: unknown = null): void {
  const db = auditMockDb();
  db.system.preferences.get = vi.fn(async () => ({ success: true, data }));
  db.system.preferences.set = vi.fn(async () => ({ success: true }));
}

/**
 * Install a minimal `auditLogs` reader the verifier walks. Rows are ordered by
 * `timestamp` (asc by default, desc when the query asks) and sliced by `limit`.
 */
export function installAuditRows(rows: readonly AuditRow[]): void {
  const db = auditMockDb();
  db.crud.findMany = vi.fn(async (_collection: string, _filter: unknown, options: unknown) => {
    const opts = options as { sort?: { timestamp?: string }; limit?: number } | undefined;
    const sorted = [...rows].sort((left, right) => {
      const a = String(left.timestamp ?? "");
      const b = String(right.timestamp ?? "");
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const ordered = opts?.sort?.timestamp === "desc" ? sorted.reverse() : sorted;
    return {
      success: true,
      data: ordered.slice(0, opts?.limit ?? ordered.length),
    };
  });
}

/** Build one entry accepted by `AuditChainService.append()`. */
export function storedAuditEntry(
  action: string,
  tenantId: string,
  timestamp: string,
  details: AuditRow = {},
): ChainedAuditEntry {
  return {
    action,
    tenantId,
    timestamp,
    actorEmail: "admin@example.com",
    actorRole: "admin",
    eventType: "data_import",
    severity: "low",
    result: "success",
    details,
  };
}
