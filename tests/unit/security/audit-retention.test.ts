/**
 * @file tests/unit/security/audit-retention.test.ts
 * @description Unit tests for audit ledger retention/archival policy.
 *
 * Features:
 * - Disabled retention (`AUDIT_RETENTION_DAYS` unset/0) is a no-op
 * - Eligible rows are archived atomically before any delete
 * - Archive write failure aborts all audit deletions
 * - Dry-run writes the archive without deleting rows
 * - Only legacy unchained rows are purged; chained rows stay to preserve verification
 * - Setting precedence (private setting before env) and benchmark skip
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockFs, mockIsMultiTenantEnabled } = vi.hoisted(() => {
  const mockFs = {
    appendFile: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    rename: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
  };
  return {
    mockFs,
    mockIsMultiTenantEnabled: vi.fn(() => false),
  };
});

vi.mock("node:fs/promises", () => ({
  default: mockFs,
  ...mockFs,
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: mockIsMultiTenantEnabled,
}));

// The archive manifest builder lives in the real audit service.
vi.unmock("@src/services/security/audit-service");

import type { IDBAdapter } from "@src/databases/db-interface";
import { hasTenantBypass } from "@src/databases/system-tenant-scope";
import {
  AUDIT_ARCHIVE_DIR_SETTING,
  AUDIT_RETENTION_DAYS_SETTING,
  parseAuditRetentionDays,
  resolveAuditRetentionSettings,
  sweepAuditRetention,
} from "@src/services/security/audit-retention";

const NOW_MS = Date.UTC(2026, 11, 22, 12, 0, 0);
const RETENTION_DAYS = 30;
const EXPECTED_CUTOFF = new Date(NOW_MS - RETENTION_DAYS * 86_400_000).toISOString();

const LEGACY_ENTRY = {
  _id: "legacy-1",
  action: "Legacy action",
  timestamp: "2020-01-01T00:00:00.000Z",
  details: { note: "pre-chain row" },
};

const CHAINED_ENTRY = {
  _id: "chained-1",
  action: "Chained action",
  timestamp: "2020-01-02T00:00:00.000Z",
  previousHash: "0".repeat(64),
  chainHash: "a".repeat(64),
  hash: "a".repeat(64),
  details: { note: "chained row" },
};

type MockDb = IDBAdapter & {
  crud: {
    findMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  system: {
    tenants: {
      list: ReturnType<typeof vi.fn>;
    };
  };
};

function createMockDb(entries: Record<string, unknown>[] = []): MockDb {
  return {
    crud: {
      findMany: vi.fn().mockResolvedValue({ success: true, data: entries }),
      deleteMany: vi
        .fn()
        .mockResolvedValue({ success: true, data: { deletedCount: entries.length } }),
    },
    system: {
      tenants: {
        list: vi.fn().mockResolvedValue({ success: true, data: [] }),
      },
    },
  } as unknown as MockDb;
}

describe("Audit retention policy", () => {
  const originalEnv = {
    AUDIT_RETENTION_DAYS: process.env.AUDIT_RETENTION_DAYS,
    AUDIT_ARCHIVE_DIR: process.env.AUDIT_ARCHIVE_DIR,
    BENCHMARK: process.env.BENCHMARK,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AUDIT_RETENTION_DAYS;
    delete process.env.AUDIT_ARCHIVE_DIR;
    delete process.env.BENCHMARK;
    delete (globalThis as { privateEnv?: unknown }).privateEnv;
    delete (globalThis as { __privateEnv?: unknown }).__privateEnv;
    mockIsMultiTenantEnabled.mockReturnValue(false);
    mockFs.appendFile.mockResolvedValue(undefined);
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.rename.mockResolvedValue(undefined);
    mockFs.unlink.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    const restore = (key: keyof typeof originalEnv) => {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("AUDIT_RETENTION_DAYS");
    restore("AUDIT_ARCHIVE_DIR");
    restore("BENCHMARK");
  });

  it("parses non-negative retention days safely", () => {
    expect(parseAuditRetentionDays(undefined)).toBe(0);
    expect(parseAuditRetentionDays("")).toBe(0);
    expect(parseAuditRetentionDays("0")).toBe(0);
    expect(parseAuditRetentionDays("45")).toBe(45);
    expect(parseAuditRetentionDays("-5")).toBe(0);
    expect(parseAuditRetentionDays("abc", 7)).toBe(7);
  });

  it("prefers the private setting over the environment and falls back to env", () => {
    process.env.AUDIT_RETENTION_DAYS = "30";
    process.env.AUDIT_ARCHIVE_DIR = "logs/env-archive";
    (globalThis as { privateEnv?: Record<string, unknown> }).privateEnv = {
      [AUDIT_RETENTION_DAYS_SETTING]: "14",
      [AUDIT_ARCHIVE_DIR_SETTING]: "logs/private-archive",
    };

    const privateResolved = resolveAuditRetentionSettings();
    expect(privateResolved.retentionDays).toBe(14);
    expect(privateResolved.archiveDir).toBe(path.resolve(process.cwd(), "logs/private-archive"));

    delete (globalThis as { privateEnv?: unknown }).privateEnv;
    const envResolved = resolveAuditRetentionSettings();
    expect(envResolved.retentionDays).toBe(30);
    expect(envResolved.archiveDir).toBe(path.resolve(process.cwd(), "logs/env-archive"));
  });

  it("is a no-op when retention is disabled (default 0)", async () => {
    const db = createMockDb([LEGACY_ENTRY]);

    const result = await sweepAuditRetention({ db, tenantScopes: [null] });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("disabled");
    expect(result.archivedEntries).toBe(0);
    expect(result.purgedEntries).toBe(0);
    expect(db.crud.findMany).not.toHaveBeenCalled();
    expect(db.crud.deleteMany).not.toHaveBeenCalled();
    expect(mockFs.writeFile).not.toHaveBeenCalled();
  });

  it("skips when BENCHMARK=true", async () => {
    process.env.BENCHMARK = "true";
    const db = createMockDb([LEGACY_ENTRY]);

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      tenantScopes: [null],
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("benchmark");
    expect(db.crud.findMany).not.toHaveBeenCalled();
  });

  it("archives eligible rows before deleting only legacy unchained rows", async () => {
    const db = createMockDb([LEGACY_ENTRY, CHAINED_ENTRY]);
    db.crud.deleteMany.mockResolvedValueOnce({ success: true, data: { deletedCount: 1 } });

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
      tenantScopes: [null],
    });

    expect(result.skipped).toBe(false);
    expect(result.archivedEntries).toBe(2);
    expect(result.purgedEntries).toBe(1);
    expect(result.retainedEntries).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.archiveFiles).toHaveLength(1);
    expect(result.archiveFiles[0]).toMatch(/audit-global-.*\.json$/);

    // Archive query uses the retention cutoff and chronological order.
    expect(db.crud.findMany).toHaveBeenCalledWith(
      "auditLogs",
      { timestamp: { $lt: EXPECTED_CUTOFF } },
      expect.objectContaining({
        limit: 10000,
        sort: { timestamp: "asc", _id: "asc" },
      }),
    );

    // Archive file is written atomically (temp → rename) and holds a signed manifest.
    expect(mockFs.mkdir).toHaveBeenCalledWith(expect.stringContaining("audit-test"), {
      recursive: true,
    });
    expect(mockFs.writeFile).toHaveBeenCalledTimes(1);
    expect(mockFs.rename).toHaveBeenCalledTimes(1);
    const archived = JSON.parse(mockFs.writeFile.mock.calls[0][1] as string);
    expect(archived.schemaVersion).toBe("1.0.0");
    expect(archived.entryCount).toBe(2);
    expect(archived.entries).toHaveLength(2);
    expect(archived.entries.map((entry: { _id: string }) => entry._id)).toEqual([
      "legacy-1",
      "chained-1",
    ]);
    expect(archived.archive).toEqual(
      expect.objectContaining({
        tenantId: null,
        retentionDays: RETENTION_DAYS,
        cutoff: EXPECTED_CUTOFF,
      }),
    );

    // Archive happens before the permanent delete.
    expect(mockFs.writeFile.mock.invocationCallOrder[0]).toBeLessThan(
      db.crud.deleteMany.mock.invocationCallOrder[0],
    );

    // Only the unchained legacy row is deleted; the chained row is retained.
    expect(db.crud.deleteMany).toHaveBeenCalledWith(
      "auditLogs",
      {
        _id: { $in: ["legacy-1"] },
        timestamp: { $lt: EXPECTED_CUTOFF },
      },
      expect.objectContaining({ permanent: true }),
    );
    const deleteOptions = db.crud.deleteMany.mock.calls[0][2];
    expect(hasTenantBypass(deleteOptions)).toBe(true);
  });

  it("does not delete anything when writing the archive fails", async () => {
    const db = createMockDb([LEGACY_ENTRY, CHAINED_ENTRY]);
    mockFs.writeFile.mockRejectedValueOnce(new Error("disk full"));

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
      tenantScopes: [null],
    });

    expect(result.archivedEntries).toBe(0);
    expect(result.purgedEntries).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("disk full");
    expect(db.crud.deleteMany).not.toHaveBeenCalled();
    expect(mockFs.rename).not.toHaveBeenCalled();
    expect(mockFs.unlink).toHaveBeenCalled();
  });

  it("dry-run archives rows without deleting them", async () => {
    const db = createMockDb([LEGACY_ENTRY, CHAINED_ENTRY]);

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
      dryRun: true,
      tenantScopes: [null],
    });

    expect(result.archivedEntries).toBe(2);
    expect(result.purgedEntries).toBe(0);
    expect(result.archiveFiles).toHaveLength(1);
    expect(mockFs.writeFile).toHaveBeenCalledTimes(1);
    expect(db.crud.deleteMany).not.toHaveBeenCalled();
  });

  it("scopes the audit query to a tenant when a tenant id is supplied", async () => {
    const tenantEntry = { ...LEGACY_ENTRY, tenantId: "tenant-1" };
    const db = createMockDb([tenantEntry]);

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
      tenantScopes: ["tenant-1" as never],
    });

    expect(result.archivedEntries).toBe(1);
    expect(db.crud.findMany).toHaveBeenCalledWith(
      "auditLogs",
      { timestamp: { $lt: EXPECTED_CUTOFF }, tenantId: "tenant-1" },
      expect.objectContaining({ tenantId: "tenant-1" }),
    );
  });

  it("reads numeric and boolean private settings", () => {
    (globalThis as { privateEnv?: Record<string, unknown> }).privateEnv = {
      [AUDIT_RETENTION_DAYS_SETTING]: 21,
      [AUDIT_ARCHIVE_DIR_SETTING]: true,
    };

    const resolved = resolveAuditRetentionSettings();

    expect(resolved.retentionDays).toBe(21);
    expect(resolved.archiveDir).toBe(path.resolve(process.cwd(), "true"));
  });

  it("falls back to the global scope when multi-tenancy is off", async () => {
    mockIsMultiTenantEnabled.mockReturnValue(false);
    const db = createMockDb([]);

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
    });

    expect(result.tenantsProcessed).toBe(1);
    expect(db.crud.findMany).toHaveBeenCalledTimes(1);
  });

  it("resolves unique tenant scopes from the tenant list in multi-tenant mode", async () => {
    mockIsMultiTenantEnabled.mockReturnValue(true);
    const db = createMockDb([]);
    db.system.tenants.list.mockResolvedValueOnce({
      success: true,
      data: [{ _id: "tenant-1" }, { _id: "tenant-1" }, {}, { _id: "tenant-2" }],
    });

    const result = await sweepAuditRetention({
      db,
      retentionDays: RETENTION_DAYS,
      archiveDir: "logs/audit-test",
      nowMs: NOW_MS,
    });

    expect(result.tenantsProcessed).toBe(2);
    expect(db.crud.findMany).toHaveBeenCalledTimes(2);
    const scopedTenants = db.crud.findMany.mock.calls.map(
      (call) => (call[2] as { tenantId?: string }).tenantId,
    );
    expect(scopedTenants).toEqual(["tenant-1", "tenant-2"]);
  });
});
