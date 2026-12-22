/**
 * @file tests/unit/services/backup-restore-safety.test.ts
 * @description Regression tests for BackupService.runRestoreSync atomicity and error handling.
 *
 * Features:
 * - Preserves `_id` on same-tenant restores so relation/media references stay intact
 * - Strips `_id` on cross-tenant restores to prevent primary-key collisions
 * - Runs all collection restores inside a single `adapter.transaction` when available
 * - Rolls back all applied collections when a later collection fails (tx and standalone MongoDB)
 * - Captures paginated snapshots (>1,000 rows, including soft-deleted) for non-transactional fallback
 * - Hoists existing-role lookup when restoring `roles.json`
 * - Fails loudly when a batch insert returns `success: false` or throws
 * - Leaves existing data untouched when a collection NDJSON file cannot be read
 * - Evicts expired UUID-keyed restore plans via `restorePlanCreatedAt` while keeping fresh ones
 * - Surfaces encrypted `manifest.json` envelopes in `listBackups()` and hides them when tenant-filtered
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupArtifactAad, encryptBackupData } from "@src/services/core/backup-crypto";
import { backupService, type BackupManifest } from "@src/services/core/backup-service";
import type { IDBAdapter } from "@src/databases/db-interface";

describe("BackupService.runRestoreSync safety", () => {
  let tmpDir: string;
  let service: typeof backupService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-backup-safety-"));
    await fs.mkdir(path.join(tmpDir, "database", "collections"), { recursive: true });
    service = backupService;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeManifest(tenantId: string): BackupManifest {
    return {
      schemaVersion: 1,
      operationType: "backup",
      cmsVersion: "0.23.0",
      adapter: "sqlite",
      tenantId,
      createdAt: "2026-12-20T00:00:00.000Z",
      createdBy: "admin",
      includesMedia: false,
      resources: {
        collections: 1,
        entries: 2,
        mediaRefs: 0,
        roles: 0,
        settings: 0,
      },
      checksums: {},
    };
  }

  function makeAdapter(overrides: {
    insertMany?: ReturnType<typeof vi.fn>;
    deleteMany?: ReturnType<typeof vi.fn>;
    findMany?: ReturnType<typeof vi.fn>;
    transaction?: ReturnType<typeof vi.fn>;
    supportsTransactions?: boolean;
  }): IDBAdapter {
    const deleteMany =
      overrides.deleteMany ?? vi.fn().mockResolvedValue({ success: true, data: 1 });
    const insertMany =
      overrides.insertMany ?? vi.fn().mockResolvedValue({ success: true, data: [] });
    const findMany = overrides.findMany ?? vi.fn().mockResolvedValue({ success: true, data: [] });
    const transaction =
      overrides.transaction ??
      vi.fn(
        async (
          fn: (tx: unknown) => Promise<{ success: boolean; data?: unknown; message?: string }>,
        ) => {
          try {
            return await fn({ id: "trx-1" });
          } catch (err) {
            return {
              success: false,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        },
      );

    return {
      ...(overrides.supportsTransactions !== undefined
        ? { capabilities: { supportsTransactions: overrides.supportsTransactions } }
        : {}),
      crud: { deleteMany, insertMany, findMany },
      transaction,
    } as unknown as IDBAdapter;
  }

  async function writeCollection(name: string, rows: Array<Record<string, unknown>>) {
    const file = path.join(tmpDir, "database", "collections", `${name}.ndjson`);
    await fs.writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  }

  it("preserves _id on same-tenant restore and passes transaction handle", async () => {
    await writeCollection("pages", [
      { _id: "id-1", title: "Home", tenantId: "global" },
      { _id: "id-2", title: "About", tenantId: "global" },
    ]);

    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: 2 });
    const insertMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const adapter = makeAdapter({ deleteMany, insertMany });

    await (
      service as unknown as {
        runRestoreSync: (
          adapter: IDBAdapter,
          backupPath: string,
          targetTenant: string,
          manifest: BackupManifest,
          decryptionKey: string | undefined,
          collectionFilter: string[] | undefined,
        ) => Promise<void>;
      }
    ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined);

    expect(deleteMany).toHaveBeenCalledWith(
      "pages",
      {},
      expect.objectContaining({
        confirmWipe: true,
        permanent: true,
        transaction: { id: "trx-1" },
      }),
    );
    expect(insertMany).toHaveBeenCalledWith(
      "pages",
      [
        expect.objectContaining({ _id: "id-1", title: "Home" }),
        expect.objectContaining({ _id: "id-2", title: "About" }),
      ],
      expect.objectContaining({ transaction: { id: "trx-1" } }),
    );
  });

  it("strips _id on cross-tenant restore to avoid primary-key collisions", async () => {
    await writeCollection("pages", [{ _id: "id-1", title: "Home", tenantId: "tenant-a" }]);

    const insertMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const adapter = makeAdapter({ insertMany });

    await (
      service as unknown as {
        runRestoreSync: (
          adapter: IDBAdapter,
          backupPath: string,
          targetTenant: string,
          manifest: BackupManifest,
          decryptionKey: string | undefined,
          collectionFilter: string[] | undefined,
        ) => Promise<void>;
      }
    ).runRestoreSync(adapter, tmpDir, "tenant-b", makeManifest("tenant-a"), undefined, undefined);

    const insertedBatch = insertMany.mock.calls[0][1] as Array<Record<string, unknown>>;
    expect(insertedBatch[0]._id).toBeUndefined();
    expect(insertedBatch[0].tenantId).toBe("tenant-b");
  });

  it("throws and rolls back when a batch insert fails", async () => {
    await writeCollection("pages", [{ _id: "id-1", title: "Home" }]);

    const insertMany = vi.fn().mockResolvedValue({ success: false, message: "disk full" });
    const adapter = makeAdapter({ insertMany });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/disk full/i);
  });

  it("does not clear existing data when a collection file cannot be read", async () => {
    const file = path.join(tmpDir, "database", "collections", "broken.ndjson");
    await fs.writeFile(file, "{not valid json\n", "utf-8");

    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: 0 });
    const insertMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const adapter = makeAdapter({ deleteMany, insertMany });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/read failed/i);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(insertMany).not.toHaveBeenCalled();
  });

  it("uses snapshot fallback instead of transaction on standalone MongoDB", async () => {
    await writeCollection("pages", [{ _id: "id-1", title: "Home", tenantId: "global" }]);

    const findMany = vi
      .fn()
      .mockResolvedValue({ success: true, data: [{ _id: "old-1", title: "Old" }] });
    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: 1 });
    const insertMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const transaction = vi.fn().mockResolvedValue({
      success: false,
      error: { code: "TRANSACTIONS_DISABLED", message: "standalone" },
    });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      transaction,
      supportsTransactions: false,
    });

    await (
      service as unknown as {
        runRestoreSync: (
          adapter: IDBAdapter,
          backupPath: string,
          targetTenant: string,
          manifest: BackupManifest,
          decryptionKey: string | undefined,
          collectionFilter: string[] | undefined,
        ) => Promise<void>;
      }
    ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined);

    expect(transaction).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      "pages",
      {},
      expect.objectContaining({
        tenantId: "global",
        limit: 500,
        offset: 0,
        includeDeleted: true,
      }),
    );
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(insertMany).toHaveBeenCalledWith(
      "pages",
      [expect.objectContaining({ _id: "id-1", title: "Home" })],
      { tenantId: "global" },
    );
  });

  it("rolls back from pre-restore snapshot when non-transactional insert fails", async () => {
    await writeCollection("pages", [{ _id: "new-1", title: "New" }]);

    const snapshot = [{ _id: "old-1", title: "Original" }];
    const findMany = vi.fn().mockResolvedValue({ success: true, data: snapshot });
    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: 1 });
    const insertMany = vi
      .fn()
      .mockResolvedValueOnce({ success: false, message: "quota exceeded" })
      .mockResolvedValueOnce({ success: true, data: snapshot });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      supportsTransactions: false,
    });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/rolled back from snapshot.*quota exceeded/i);

    expect(insertMany).toHaveBeenNthCalledWith(2, "pages", snapshot, { tenantId: "global" });
  });

  it("wraps multiple collections in a single transaction and rolls back all on failure", async () => {
    await writeCollection("a_pages", [{ _id: "p1", title: "New Page" }]);
    await writeCollection("b_posts", [{ _id: "q1", title: "New Post" }]);

    const committed = new Map<string, Array<Record<string, unknown>>>([
      ["a_pages", [{ _id: "orig-p", title: "Original Page" }]],
      ["b_posts", [{ _id: "orig-q", title: "Original Post" }]],
    ]);
    let staged: Map<string, Array<Record<string, unknown>>> | null = null;

    const deleteMany = vi.fn().mockImplementation(async (col: string) => {
      (staged ?? committed).set(col, []);
      return { success: true, data: 1 };
    });
    const insertMany = vi
      .fn()
      .mockImplementation(async (col: string, rows: Array<Record<string, unknown>>) => {
        if (col === "b_posts") {
          return { success: false, message: "write failed" };
        }
        (staged ?? committed).set(col, rows);
        return { success: true, data: rows };
      });
    const transaction = vi.fn(
      async (
        fn: (tx: unknown) => Promise<{ success: boolean; data?: unknown; message?: string }>,
      ) => {
        staged = new Map(Array.from(committed.entries(), ([k, v]) => [k, [...v]]));
        try {
          const result = await fn({ id: "trx-single" });
          if (result.success) {
            committed.clear();
            for (const [k, v] of staged) committed.set(k, v);
          }
          staged = null;
          return result;
        } catch (err) {
          staged = null;
          return {
            success: false,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    );
    const adapter = makeAdapter({ deleteMany, insertMany, transaction });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/atomic restore rolled back across \[a_pages, b_posts\].*write failed/i);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith(
      "a_pages",
      {},
      expect.objectContaining({ transaction: { id: "trx-single" } }),
    );
    expect(deleteMany).toHaveBeenCalledWith(
      "b_posts",
      {},
      expect.objectContaining({ transaction: { id: "trx-single" } }),
    );
    expect(committed.get("a_pages")).toEqual([{ _id: "orig-p", title: "Original Page" }]);
    expect(committed.get("b_posts")).toEqual([{ _id: "orig-q", title: "Original Post" }]);
  });

  it("rolls back all touched collections in reverse order on standalone MongoDB failure", async () => {
    await writeCollection("a_pages", [{ _id: "new-p", title: "New Page" }]);
    await writeCollection("b_posts", [{ _id: "new-q", title: "New Post" }]);

    const store = new Map<string, Array<Record<string, unknown>>>([
      ["a_pages", [{ _id: "orig-p", title: "Original Page" }]],
      ["b_posts", [{ _id: "orig-q", title: "Original Post" }]],
    ]);
    let failBPostsOnce = true;

    const findMany = vi
      .fn()
      .mockImplementation(
        async (col: string, _filter: unknown, opts?: { offset?: number; limit?: number }) => {
          const all = store.get(col) ?? [];
          const offset = opts?.offset ?? 0;
          const limit = opts?.limit ?? 500;
          return { success: true, data: all.slice(offset, offset + limit) };
        },
      );
    const deleteMany = vi.fn().mockImplementation(async (col: string) => {
      store.set(col, []);
      return { success: true, data: 1 };
    });
    const insertMany = vi
      .fn()
      .mockImplementation(async (col: string, rows: Array<Record<string, unknown>>) => {
        if (col === "b_posts" && failBPostsOnce) {
          failBPostsOnce = false;
          return { success: false, message: "disk full on b_posts" };
        }
        store.set(col, [...(store.get(col) ?? []), ...rows]);
        return { success: true, data: rows };
      });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      supportsTransactions: false,
    });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/rolled back from snapshot: \[b_posts, a_pages\].*disk full on b_posts/i);

    expect(store.get("a_pages")).toEqual([{ _id: "orig-p", title: "Original Page" }]);
    expect(store.get("b_posts")).toEqual([{ _id: "orig-q", title: "Original Post" }]);
  });

  it("paginates pre-restore snapshots past 1,000 rows including soft-deleted records", async () => {
    await writeCollection("pages", [{ _id: "new-1", title: "Replacement" }]);

    const originalRows: Array<Record<string, unknown>> = Array.from({ length: 1120 }, (_, i) => ({
      _id: `row-${i}`,
      title: `Row ${i}`,
      ...(i === 1119 ? { isDeleted: true } : {}),
    }));
    const store: Array<Record<string, unknown>> = [...originalRows];

    const findMany = vi
      .fn()
      .mockImplementation(
        async (_col: string, _filter: unknown, opts?: { offset?: number; limit?: number }) => {
          const offset = opts?.offset ?? 0;
          const limit = opts?.limit ?? 500;
          return { success: true, data: store.slice(offset, offset + limit) };
        },
      );
    const deleteMany = vi.fn().mockImplementation(async () => {
      store.length = 0;
      return { success: true, data: 0 };
    });
    let failFirstInsert = true;
    const insertMany = vi
      .fn()
      .mockImplementation(async (_col: string, rows: Array<Record<string, unknown>>) => {
        if (failFirstInsert) {
          failFirstInsert = false;
          return { success: false, message: "insert aborted" };
        }
        store.push(...rows);
        return { success: true, data: rows };
      });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      supportsTransactions: false,
    });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/rolled back from snapshot.*insert aborted/i);

    expect(findMany).toHaveBeenCalledTimes(3);
    expect(findMany.mock.calls.map((c) => c[2])).toEqual([
      expect.objectContaining({ limit: 500, offset: 0, includeDeleted: true }),
      expect.objectContaining({ limit: 500, offset: 500, includeDeleted: true }),
      expect.objectContaining({ limit: 500, offset: 1000, includeDeleted: true }),
    ]);
    expect(store).toHaveLength(1120);
    expect(store[1119]).toEqual({ _id: "row-1119", title: "Row 1119", isDeleted: true });
  });

  it("streams 10,000-row snapshot rollback in 500-row NDJSON batches and removes temp dir", async () => {
    await writeCollection("pages", [{ _id: "new-1", title: "Replacement" }]);
    const beforeDirs = new Set(
      (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith("svelty-restore-snap-")),
    );

    const rowCount = 10_000;
    const store: Array<Record<string, unknown>> = Array.from({ length: rowCount }, (_, i) => ({
      _id: `row-${i}`,
      title: `Row ${i}`,
      ...(i === 9_999 ? { isDeleted: true } : {}),
    }));

    const findMany = vi
      .fn()
      .mockImplementation(
        async (_col: string, _filter: unknown, opts?: { offset?: number; limit?: number }) => {
          const offset = opts?.offset ?? 0;
          const limit = opts?.limit ?? 500;
          return { success: true, data: store.slice(offset, offset + limit) };
        },
      );
    const deleteMany = vi.fn().mockImplementation(async () => {
      store.length = 0;
      return { success: true, data: 0 };
    });
    let failFirstInsert = true;
    const insertBatchSizes: number[] = [];
    const insertMany = vi
      .fn()
      .mockImplementation(async (_col: string, rows: Array<Record<string, unknown>>) => {
        if (failFirstInsert) {
          failFirstInsert = false;
          return { success: false, message: "insert aborted" };
        }
        insertBatchSizes.push(rows.length);
        store.push(...rows);
        return { success: true, data: rows };
      });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      supportsTransactions: false,
    });

    await expect(
      (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined),
    ).rejects.toThrow(/rolled back from snapshot.*insert aborted/i);

    expect(insertBatchSizes).toHaveLength(20);
    expect(insertBatchSizes.every((n) => n === 500)).toBe(true);
    expect(store).toHaveLength(rowCount);
    expect(store[9_999]).toEqual({ _id: "row-9999", title: "Row 9999", isDeleted: true });

    const afterDirs = (await fs.readdir(os.tmpdir())).filter(
      (n) => n.startsWith("svelty-restore-snap-") && !beforeDirs.has(n),
    );
    expect(afterDirs).toEqual([]);
  });

  it("retains the temp NDJSON snapshot directory when snapshot rollback fails", async () => {
    await writeCollection("pages", [{ _id: "new-1", title: "Replacement" }]);

    const findMany = vi
      .fn()
      .mockResolvedValue({ success: true, data: [{ _id: "orig-1", title: "Original" }] });
    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: 1 });
    const insertMany = vi.fn().mockResolvedValue({ success: false, message: "write failed" });
    const adapter = makeAdapter({
      findMany,
      deleteMany,
      insertMany,
      supportsTransactions: false,
    });

    let errMessage = "";
    try {
      await (
        service as unknown as {
          runRestoreSync: (
            adapter: IDBAdapter,
            backupPath: string,
            targetTenant: string,
            manifest: BackupManifest,
            decryptionKey: string | undefined,
            collectionFilter: string[] | undefined,
          ) => Promise<void>;
        }
      ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined);
    } catch (err) {
      errMessage = err instanceof Error ? err.message : String(err);
    }

    expect(errMessage).toMatch(/recovery files kept at/i);
    const match = errMessage.match(/recovery files kept at ([^)]+)\)/);
    expect(match?.[1]).toBeTruthy();
    const keptDir = match![1];
    try {
      const files = await fs.readdir(keptDir);
      expect(files).toHaveLength(1);
      const raw = await fs.readFile(path.join(keptDir, files[0]), "utf-8");
      expect(JSON.parse(raw.trim())).toEqual({ _id: "orig-1", title: "Original" });
    } finally {
      await fs.rm(keptDir, { recursive: true, force: true });
    }
  });

  it("queries existing roles once when restoring roles.json", async () => {
    const rolesFile = path.join(tmpDir, "database", "roles.json");
    await fs.writeFile(
      rolesFile,
      JSON.stringify([
        { _id: "r1", name: "admin" },
        { _id: "r2", name: "editor" },
        { _id: "r3", name: "author" },
      ]),
      "utf-8",
    );

    const findMany = vi.fn().mockResolvedValue({
      success: true,
      data: [{ _id: "existing-admin", name: "admin" }],
    });
    const update = vi.fn().mockResolvedValue({ success: true, data: {} });
    const insert = vi
      .fn()
      .mockImplementation(async (_col: string, data: Record<string, unknown>) => ({
        success: true,
        data: { _id: `new-${String(data.name)}`, ...data },
      }));
    const adapter = {
      crud: {
        findMany,
        deleteMany: vi.fn().mockResolvedValue({ success: true, data: 0 }),
        insertMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
        update,
        insert,
      },
      transaction: vi.fn(),
    } as unknown as IDBAdapter;

    await (
      service as unknown as {
        runRestoreSync: (
          adapter: IDBAdapter,
          backupPath: string,
          targetTenant: string,
          manifest: BackupManifest,
          decryptionKey: string | undefined,
          collectionFilter: string[] | undefined,
        ) => Promise<void>;
      }
    ).runRestoreSync(adapter, tmpDir, "global", makeManifest("global"), undefined, undefined);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it("evicts expired UUID-keyed restore plans via restorePlanCreatedAt while keeping fresh ones", () => {
    const internal = service as unknown as {
      restorePlans: Map<string, unknown>;
      restorePlanCreatedAt: Map<string, number>;
    };
    const oldId = "plan_550e8400-e29b-41d4-a716-446655440000";
    const freshId = "plan_6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    const orphanId = "plan_orphan-without-timestamp";
    const now = Date.now();

    internal.restorePlans.set(oldId, { planId: oldId });
    internal.restorePlanCreatedAt.set(oldId, now - 10_000);
    internal.restorePlans.set(freshId, { planId: freshId });
    internal.restorePlanCreatedAt.set(freshId, now - 500);
    internal.restorePlans.set(orphanId, { planId: orphanId });

    try {
      service.cleanupPlans(5_000);
      expect(internal.restorePlans.has(oldId)).toBe(false);
      expect(internal.restorePlanCreatedAt.has(oldId)).toBe(false);
      expect(internal.restorePlans.has(orphanId)).toBe(false);
      expect(internal.restorePlans.has(freshId)).toBe(true);
      expect(internal.restorePlanCreatedAt.has(freshId)).toBe(true);
    } finally {
      internal.restorePlans.delete(oldId);
      internal.restorePlanCreatedAt.delete(oldId);
      internal.restorePlans.delete(freshId);
      internal.restorePlanCreatedAt.delete(freshId);
      internal.restorePlans.delete(orphanId);
      internal.restorePlanCreatedAt.delete(orphanId);
    }
  });

  it("caps retained restore plans and evicts the oldest entries first", () => {
    const internal = service as unknown as {
      restorePlans: Map<string, unknown>;
      restorePlanCreatedAt: Map<string, number>;
    };
    const addedIds: string[] = [];
    const now = Date.now();

    try {
      for (let i = 0; i < 120; i++) {
        const id = `plan_cap-${String(i).padStart(3, "0")}`;
        addedIds.push(id);
        internal.restorePlans.set(id, { planId: id });
        internal.restorePlanCreatedAt.set(id, now - (120 - i) * 1000);
      }

      service.cleanupPlans(3_600_000);

      expect(internal.restorePlans.size).toBeLessThanOrEqual(100);
      expect(internal.restorePlans.has(addedIds[0]!)).toBe(false);
      expect(internal.restorePlans.has(addedIds[119]!)).toBe(true);
    } finally {
      for (const id of addedIds) {
        internal.restorePlans.delete(id);
        internal.restorePlanCreatedAt.delete(id);
      }
    }
  });

  it("sweeps abandoned restore plans on createRestorePlan and restoreBackup", async () => {
    const cleanupSpy = vi.spyOn(service, "cleanupPlans");
    try {
      await service.createRestorePlan("missing-backup", { storageDir: tmpDir });
      expect(cleanupSpy).toHaveBeenCalled();

      cleanupSpy.mockClear();
      await service.restoreBackup("missing-backup", {
        confirmed: false,
        storageDir: tmpDir,
      });
      expect(cleanupSpy).toHaveBeenCalled();
    } finally {
      cleanupSpy.mockRestore();
    }
  });

  it("detects encrypted manifests in listBackups and omits them under tenant filtering", async () => {
    const backupsRoot = path.join(tmpDir, "storage", "backups");
    const encDir = path.join(backupsRoot, "backup-encrypted");
    const plainDir = path.join(backupsRoot, "backup-plain");
    await fs.mkdir(encDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });

    const encryptedManifest = await encryptBackupData(
      JSON.stringify(makeManifest("tenant-a")),
      "test-backup-key-with-sufficient-entropy-123456",
      backupArtifactAad("manifest.json"),
    );
    await fs.writeFile(path.join(encDir, "manifest.json"), encryptedManifest);
    await fs.writeFile(
      path.join(plainDir, "manifest.json"),
      JSON.stringify(makeManifest("tenant-a")),
      "utf-8",
    );

    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    try {
      const all = await service.listBackups();
      expect(all.success).toBe(true);
      const encArtifact = all.backups.find((b) => b.label === "backup-encrypted");
      const plainArtifact = all.backups.find((b) => b.label === "backup-plain");
      expect(encArtifact).toMatchObject({
        encrypted: true,
        tenantId: "encrypted",
        adapter: "unknown",
      });
      expect(plainArtifact).toMatchObject({
        encrypted: false,
        tenantId: "tenant-a",
      });

      const scoped = await service.listBackups("tenant-a");
      expect(scoped.success).toBe(true);
      expect(scoped.backups.map((b) => b.label)).toEqual(["backup-plain"]);
    } finally {
      cwdSpy.mockRestore();
    }
  });
});
