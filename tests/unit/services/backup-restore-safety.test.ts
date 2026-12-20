/**
 * @file tests/unit/services/backup-restore-safety.test.ts
 * @description Regression tests for BackupService.runRestoreSync atomicity and error handling.
 *
 * Features:
 * - Preserves `_id` on same-tenant restores so relation/media references stay intact
 * - Strips `_id` on cross-tenant restores to prevent primary-key collisions
 * - Runs each collection restore inside `adapter.transaction` when available
 * - Fails loudly when a batch insert returns `success: false` or throws
 * - Leaves existing data untouched when a collection NDJSON file cannot be read
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("lists collections already applied when a later collection fails", async () => {
    await writeCollection("a_pages", [{ _id: "p1", title: "Page" }]);
    await writeCollection("b_posts", [{ _id: "q1", title: "Post" }]);

    const insertMany = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValueOnce({ success: false, message: "write failed" });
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
    ).rejects.toThrow(/applied before failure: \[a_pages\]/i);
  });
});
