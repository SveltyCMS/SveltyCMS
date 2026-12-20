/**
 * @file tests/kernel/concurrency-and-backup-kernel.test.ts
 * @description Zero-mock real-SQLite Kernel Test Suite battle-testing high-risk production
 * failure modes: N-way optimistic-lock contention, full-stack multi-tenant isolation,
 * disaster-recovery backup/corrupt/restore round-trips, and real ZIP extension installation
 * + capability-enforced plugin sandboxing.
 *
 * Features:
 * - 10-way concurrent `Promise.allSettled` optimistic-locking race proving exact-1 winner,
 *   N-1 `409 VERSION_CONFLICT` rejections, zero lost updates, and sequential retry replay
 * - Full-stack two-tenant isolation across `auth_users`, `auth_sessions`, `system_preferences`,
 *   collections, drafts, revisions, temporal `asOf` reads, L1/L2 caches, and tenant cascade delete
 * - Isolated `os.tmpdir()` disaster-recovery backup → wipe/corrupt → restore round-trips for
 *   file-backed SQLite (`VACUUM INTO` + `SCHB3` AAD AES-256-GCM), `ContentPackageService`,
 *   and `BackupService` path-containment & archive encryption
 * - Real PKZIP (`.zip`) extension archive creation, loopback HTTP marketplace download,
 *   fail-closed checksum + static scan + path-traversal rejection, SVG sanitization, atomic
 *   upgrade rollback, and real `:memory:` SQLite plugin sandbox enforcement (`db.crud` allowed;
 *   `db.auth`, `db.system`, `db.queryBuilder`, `db.raw`, protected tables denied)
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKernelHarness, unwrapResult, type KernelHarness } from "./kernel-harness";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { collectionTableName } from "@src/databases/core/collection-name";
import { cacheService } from "@src/databases/cache/cache-service";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import {
  reconstructRevisionSnapshot,
  type TransactionalRevisionStore,
} from "@src/services/sdk/namespaces/collections/revisions";
import { settingsService, type PrivateEnv } from "@src/services/core/settings-service";
import { tenantService } from "@src/services/core/tenant-service";
import { resolveBackupPath } from "@src/services/core/backup-archive";
import {
  backupArtifactAad,
  decryptBackupData,
  encryptBackupData,
} from "@src/services/core/backup-crypto";
import { backupService } from "@src/services/core/backup-service";
import {
  contentPackageService,
  type ContentPackage,
} from "@src/services/core/content-package-service";
import {
  hashPackageFiles,
  installPlugin,
} from "@src/services/intelligence/marketplace-install.server";
import { marketplace, type MarketplacePlugin } from "@src/services/intelligence/marketplace-client";
import { allowTestEgressOrigin } from "@src/utils/egress-guard";
import {
  assertPluginFsAllowed,
  assertPluginNetworkAllowed,
  createScopedDbAdapter,
  readSandboxedEnv,
  validatePluginManifest,
  wrapHook,
  wrapSSRHook,
  type PluginRuntimeManifest,
} from "@src/plugins/sandbox";
import type { PluginContext } from "@src/plugins/types";
import { nowISODateString, toISOString } from "@utils/date";
import { StatusTypes, type Schema } from "@src/content/types";
import type {
  BaseEntity,
  ContentDraft,
  ContentRevision,
  DatabaseId,
  PaginatedResult,
  User,
} from "@src/databases/db-interface";

// ============================================================================
// Shared Types & Helpers
// ============================================================================

interface ArticleEntry extends BaseEntity {
  title: string;
  body?: string;
  slug?: string;
  changelog?: string;
  syncId?: string;
  status?: string;
  metadata?: Record<string, unknown>;
}

interface ProductEntry extends BaseEntity {
  sku: string;
  title: string;
  price?: number;
  status?: string;
  specs?: Record<string, unknown>;
}

interface AuthorEntry extends BaseEntity {
  name: string;
  bio?: string;
  slug?: string;
  syncId?: string;
  status?: string;
}

const ARTICLES_COLLECTION = "articles";
const AUTHORS_COLLECTION = "authors";
const PRODUCTS_COLLECTION = "products";

function buildArticlesSchema(): Schema {
  return {
    _id: ARTICLES_COLLECTION,
    name: ARTICLES_COLLECTION,
    slug: ARTICLES_COLLECTION,
    revision: true,
    revisionLimit: 50,
    fields: [
      { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "body", label: "Body", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "slug", label: "Slug", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "changelog", label: "Changelog", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "syncId", label: "Sync ID", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "metadata", label: "Metadata", widget: { Name: "Input" }, type: "object" },
    ],
  } as Schema;
}

function buildAuthorsSchema(): Schema {
  return {
    _id: AUTHORS_COLLECTION,
    name: AUTHORS_COLLECTION,
    slug: AUTHORS_COLLECTION,
    fields: [
      { db_fieldName: "name", label: "Name", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "bio", label: "Bio", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "slug", label: "Slug", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "syncId", label: "Sync ID", widget: { Name: "Input" }, type: "string" },
    ],
  } as Schema;
}

function buildProductsSchema(): Schema {
  return {
    _id: PRODUCTS_COLLECTION,
    name: PRODUCTS_COLLECTION,
    slug: PRODUCTS_COLLECTION,
    fields: [
      { db_fieldName: "sku", label: "SKU", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
      { db_fieldName: "price", label: "Price", widget: { Name: "Number" }, type: "number" },
      { db_fieldName: "specs", label: "Specs", widget: { Name: "Input" }, type: "object" },
    ],
  } as Schema;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Minimal Spec-Compliant PKZIP (.zip) Builder & Reader (Deflate + IEEE CRC-32)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a real PKZIP archive buffer (local headers + deflate payload + central directory + EOCD). */
function buildZipArchive(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const entries = Object.entries(files);

  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.from(content, "utf8");
    const compressedBuf = deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressedBuf);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/** Parses a PKZIP archive buffer, validates CRC-32 per entry, and returns UTF-8 file map. */
function extractZipArchive(zipBuf: Buffer): Record<string, string> {
  // Locate End of Central Directory (EOCD)
  let eocdPos = -1;
  for (let i = zipBuf.length - 22; i >= 0; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory record");
  }

  const entryCount = zipBuf.readUInt16LE(eocdPos + 10);
  const centralOffset = zipBuf.readUInt32LE(eocdPos + 16);
  const files: Record<string, string> = {};
  let cursor = centralOffset;

  for (let i = 0; i < entryCount; i++) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory signature at entry ${i}`);
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header signature for "${name}"`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compressedSize);

    const raw = method === 8 ? inflateRawSync(payload) : payload;
    if (crc32(raw) !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for "${name}"`);
    }
    files[name] = raw.toString("utf8");
  }

  return files;
}

// ============================================================================
// 1. N-way Concurrent Optimistic Locking (Real :memory: SQLite)
// ============================================================================

describe("Kernel: N-Way Concurrent Optimistic Locking (Real :memory: SQLite)", () => {
  const TENANT_CONCURRENCY = "tenant-cas-race" as DatabaseId;
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildArticlesSchema()],
      tenantId: TENANT_CONCURRENCY,
    });
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("admits exactly 1 winner and rejects N-1 writers with 409 VERSION_CONFLICT under 10-way Promise.all contention, then commits all retries cleanly", async () => {
    const WRITER_COUNT = 10;

    // 1. Seed initial v1 document
    const v1 = await kernel.createEntry<ArticleEntry>(ARTICLES_COLLECTION, {
      title: "Shared Spec v1",
      body: "Baseline content",
      slug: "shared-spec",
      changelog: "init",
      status: StatusTypes.publish,
    });
    expect(v1._id).toBeTruthy();
    expect(v1.updatedAt).toBeTruthy();

    // Advance clock past v1.updatedAt millisecond so the winning CAS write stamps a strictly newer updatedAt
    await waitMs(10);

    // 2. Fire 10 concurrent writers targeting the exact same expectedVersion (mixing ISO, ETag, and epoch-ms token formats)
    const expectedEpochMs = Date.parse(v1.updatedAt);
    const writerResults = await Promise.allSettled(
      Array.from({ length: WRITER_COUNT }, (_, idx) => {
        const writerTag = `writer-${idx}`;
        const versionToken =
          idx % 3 === 0
            ? v1.updatedAt
            : idx % 3 === 1
              ? `"${v1._id}-${v1.updatedAt}"`
              : expectedEpochMs;
        return kernel.updateEntry<ArticleEntry>(
          ARTICLES_COLLECTION,
          v1._id,
          {
            title: `Committed by ${writerTag}`,
            body: `Payload owned exclusively by ${writerTag}`,
            changelog: `init,${writerTag}`,
          },
          { expectedVersion: versionToken },
        );
      }),
    );

    const winners: Array<{ idx: number; entry: ArticleEntry }> = [];
    const conflicts: Array<{ idx: number; reason: unknown }> = [];

    for (let idx = 0; idx < writerResults.length; idx++) {
      const outcome = writerResults[idx];
      if (outcome.status === "fulfilled") {
        winners.push({ idx, entry: outcome.value });
      } else {
        conflicts.push({ idx, reason: outcome.reason });
      }
    }

    // Exact CAS mutual-exclusion proof: 1 winner, N-1 conflicts
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(WRITER_COUNT - 1);

    const winningWriter = winners[0];
    const winningTag = `writer-${winningWriter.idx}`;
    const persistedAfterRace = await kernel.getEntry<ArticleEntry>(ARTICLES_COLLECTION, v1._id);
    expect(persistedAfterRace).not.toBeNull();
    expect(persistedAfterRace?.title).toBe(`Committed by ${winningTag}`);
    expect(persistedAfterRace?.body).toBe(`Payload owned exclusively by ${winningTag}`);
    expect(persistedAfterRace?.changelog).toBe(`init,${winningTag}`);
    expect(persistedAfterRace?.updatedAt).not.toBe(v1.updatedAt);

    // Every losing writer must receive structured 409 VERSION_CONFLICT carrying the winning version
    for (const conflict of conflicts) {
      expect(conflict.reason).toMatchObject({
        status: 409,
        code: "VERSION_CONFLICT",
      });
    }

    // Exactly 1 pre-write revision snapshot recorded (preserving v1)
    const historyAfterRace = unwrapResult<PaginatedResult<ContentRevision>>(
      await kernel.adapter.content.revisions.getHistory(v1._id as DatabaseId, {
        page: 1,
        pageSize: 50,
      }),
      "getHistory after CAS race",
    );
    expect(historyAfterRace.total).toBe(1);

    // 3. Replay all N-1 losing writers sequentially with refreshed expectedVersion tokens (zero lost updates)
    const committedOrder: string[] = [winningTag];
    for (const conflict of conflicts) {
      const retryTag = `writer-${conflict.idx}`;
      const latest = await kernel.getEntry<ArticleEntry>(ARTICLES_COLLECTION, v1._id);
      expect(latest).not.toBeNull();

      await waitMs(5);
      const updated = await kernel.updateEntry<ArticleEntry>(
        ARTICLES_COLLECTION,
        v1._id,
        {
          title: `Committed by ${retryTag}`,
          body: `Sequential retry after conflict by ${retryTag}`,
          changelog: `${latest?.changelog ?? ""},${retryTag}`,
        },
        { expectedVersion: latest?.updatedAt },
      );
      expect(updated.updatedAt).not.toBe(latest?.updatedAt);
      committedOrder.push(retryTag);
    }

    // Verify all 10 writers are accounted for in the final live row without a single lost update
    const finalRow = await kernel.getEntry<ArticleEntry>(ARTICLES_COLLECTION, v1._id);
    expect(finalRow).not.toBeNull();
    const recordedWriters = (finalRow?.changelog ?? "").split(",");
    expect(recordedWriters).toEqual(["init", ...committedOrder]);
    expect(new Set(recordedWriters).size).toBe(WRITER_COUNT + 1);

    // Verify full 10-version revision chain is reconstructable end-to-end
    const finalHistory = unwrapResult<PaginatedResult<ContentRevision>>(
      await kernel.adapter.content.revisions.getHistory(v1._id as DatabaseId, {
        page: 1,
        pageSize: 50,
      }),
      "getHistory after sequential retries",
    );
    expect(finalHistory.total).toBe(WRITER_COUNT);

    const revStore = kernel.adapter.content.revisions as unknown as TransactionalRevisionStore;
    const rev1 = await reconstructRevisionSnapshot(revStore, v1._id as DatabaseId, 1, {
      tenantId: TENANT_CONCURRENCY,
    });
    expect(rev1?.title).toBe("Shared Spec v1");
    expect(rev1?.changelog).toBe("init");

    const rev2 = await reconstructRevisionSnapshot(revStore, v1._id as DatabaseId, 2, {
      tenantId: TENANT_CONCURRENCY,
    });
    expect(rev2?.title).toBe(`Committed by ${winningTag}`);

    const rev10 = await reconstructRevisionSnapshot(revStore, v1._id as DatabaseId, WRITER_COUNT, {
      tenantId: TENANT_CONCURRENCY,
    });
    expect(rev10?.title).toBe(`Committed by ${committedOrder[WRITER_COUNT - 2]}`);
  });

  it("allows concurrent CAS updates across 8 distinct entries in parallel with 0 false conflicts", async () => {
    const entries = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        kernel.createEntry<ArticleEntry>(ARTICLES_COLLECTION, {
          title: `Independent Doc ${idx} v1`,
          slug: `independent-${idx}`,
          status: StatusTypes.draft,
        }),
      ),
    );
    await waitMs(10);

    const updated = await Promise.all(
      entries.map((entry, idx) =>
        kernel.updateEntry<ArticleEntry>(
          ARTICLES_COLLECTION,
          entry._id,
          { title: `Independent Doc ${idx} v2` },
          { expectedVersion: entry.updatedAt },
        ),
      ),
    );

    expect(updated).toHaveLength(8);
    for (let idx = 0; idx < updated.length; idx++) {
      expect(updated[idx].title).toBe(`Independent Doc ${idx} v2`);
      expect(updated[idx].updatedAt).not.toBe(entries[idx].updatedAt);
    }
  });
});

// ============================================================================
// 2. Real Multi-Tenant Full-Stack Isolation (`tenant-a` vs `tenant-b`)
// ============================================================================

describe("Kernel: Real Multi-Tenant Full-Stack Isolation (tenant-a vs tenant-b)", () => {
  const TENANT_A = "tenant-a" as DatabaseId;
  const TENANT_B = "tenant-b" as DatabaseId;
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({
      schemas: [buildArticlesSchema()],
      tenantId: null,
      bindGlobals: true,
    });
    await tenantService.createTenant("Tenant Alpha Org", "owner-a", String(TENANT_A));
    await tenantService.createTenant("Tenant Beta Org", "owner-b", String(TENANT_B));
  });

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("enforces strict isolation across auth_users and auth_sessions (reads, updates, session validation, and deletes)", async () => {
    const futureExpiry = toISOString(new Date(Date.now() + 3_600_000));

    // Same email registered independently in tenant-a and tenant-b
    const userA = unwrapResult<User>(
      await kernel.adapter.auth.createUser({
        email: "shared-admin@corp.test",
        username: "alpha-admin",
        firstName: "Alice",
        role: "admin",
        isAdmin: true,
        tenantId: TENANT_A,
      }),
      "createUser tenant-a",
    );
    const userB = unwrapResult<User>(
      await kernel.adapter.auth.createUser({
        email: "shared-admin@corp.test",
        username: "beta-admin",
        firstName: "Bob",
        role: "admin",
        isAdmin: true,
        tenantId: TENANT_B,
      }),
      "createUser tenant-b",
    );
    expect(userA._id).not.toBe(userB._id);

    const sessionA = unwrapResult<{ _id: string }>(
      await kernel.adapter.auth.createSession({
        user_id: userA._id,
        expires: futureExpiry,
        tenantId: TENANT_A,
        userAgent: "AlphaBrowser/1.0",
      }),
      "createSession tenant-a",
    );
    const sessionB = unwrapResult<{ _id: string }>(
      await kernel.adapter.auth.createSession({
        user_id: userB._id,
        expires: futureExpiry,
        tenantId: TENANT_B,
        userAgent: "BetaBrowser/1.0",
      }),
      "createSession tenant-b",
    );

    // Email lookup resolves strictly within requested tenant
    const lookupA = unwrapResult<User | null>(
      await kernel.adapter.auth.getUserByEmail({
        email: "shared-admin@corp.test",
        tenantId: TENANT_A,
      }),
      "getUserByEmail tenant-a",
    );
    const lookupB = unwrapResult<User | null>(
      await kernel.adapter.auth.getUserByEmail({
        email: "shared-admin@corp.test",
        tenantId: TENANT_B,
      }),
      "getUserByEmail tenant-b",
    );
    expect(lookupA?._id).toBe(userA._id);
    expect(lookupB?._id).toBe(userB._id);

    // Cross-tenant getUserById MUST return null
    const crossUserRead = unwrapResult<User | null>(
      await kernel.adapter.auth.getUserById(userA._id, { tenantId: TENANT_B }),
      "cross-tenant getUserById",
    );
    expect(crossUserRead).toBeNull();

    // getAllUsers scoped by tenant MUST never leak foreign users
    const allUsersA = unwrapResult<User[]>(
      await kernel.adapter.auth.getAllUsers({}, { tenantId: TENANT_A }),
      "getAllUsers tenant-a",
    );
    expect(allUsersA.map((u) => u._id)).toEqual([userA._id]);

    // Session validation MUST accept own tenant and reject foreign tenant
    const validOwnSession = unwrapResult<User | null>(
      await kernel.adapter.auth.validateSession(sessionA._id as DatabaseId, {
        tenantId: TENANT_A,
      }),
      "validateSession own tenant",
    );
    expect(validOwnSession?._id).toBe(userA._id);

    const crossSessionValidation = unwrapResult<User | null>(
      await kernel.adapter.auth.validateSession(sessionA._id as DatabaseId, {
        tenantId: TENANT_B,
      }),
      "validateSession cross tenant",
    );
    expect(crossSessionValidation).toBeNull();

    const activeSessionsB = unwrapResult<Array<{ _id: string }>>(
      await kernel.adapter.auth.getAllActiveSessions({ tenantId: TENANT_B }),
      "getAllActiveSessions tenant-b",
    );
    expect(activeSessionsB.map((s) => s._id)).toEqual([sessionB._id]);

    // Cross-tenant updateUserAttributes MUST fail and preserve Alice's record
    const crossUpdate = await kernel.adapter.auth.updateUserAttributes(
      userA._id,
      { firstName: "HijackedByB" },
      { tenantId: TENANT_B },
    );
    expect(crossUpdate.success).toBe(false);
    const aliceAfterAttempt = unwrapResult<User | null>(
      await kernel.adapter.auth.getUserById(userA._id, { tenantId: TENANT_A }),
      "verify alice intact",
    );
    expect(aliceAfterAttempt?.firstName).toBe("Alice");

    // Cross-tenant deleteSession & deleteUser MUST NOT touch tenant-a's session or user
    await kernel.adapter.auth.deleteSession(sessionA._id as DatabaseId, { tenantId: TENANT_B });
    await kernel.adapter.auth.deleteUser(userA._id, { tenantId: TENANT_B });

    const sessionStillValid = unwrapResult<User | null>(
      await kernel.adapter.auth.validateSession(sessionA._id as DatabaseId, {
        tenantId: TENANT_A,
      }),
      "validateSession after cross-tenant delete attempt",
    );
    expect(sessionStillValid?._id).toBe(userA._id);
  });

  it("isolates system_preferences, SettingsService caches, collections, drafts, revision restores, and L1/L2 caches between tenants", async () => {
    const user = kernel.defaultUser as unknown as User;
    const settingsOverrides = {
      dbAdapter: kernel.adapter,
      getPrivateEnv: () => ({}) as PrivateEnv,
    };

    // 1. System settings per tenant
    await settingsService.setPublicSetting("SITE_NAME", "Global Base", "global");
    await settingsService.setPublicSetting("SITE_NAME", "Alpha Portal", String(TENANT_A));
    await settingsService.setPublicSetting("SITE_NAME", "Beta Portal", String(TENANT_B));
    await settingsService.setPublicSetting("SITE_SLOGAN", "Only Alpha Slogan", String(TENANT_A));

    await settingsService.loadSettingsCache("global", settingsOverrides);
    await settingsService.loadSettingsCache(String(TENANT_A), settingsOverrides);
    await settingsService.loadSettingsCache(String(TENANT_B), settingsOverrides);

    expect(await settingsService.getPublicSetting("SITE_NAME", String(TENANT_A))).toBe(
      "Alpha Portal",
    );
    expect(await settingsService.getPublicSetting("SITE_NAME", String(TENANT_B))).toBe(
      "Beta Portal",
    );
    expect(await settingsService.getPublicSetting("SITE_SLOGAN", String(TENANT_A))).toBe(
      "Only Alpha Slogan",
    );
    expect(await settingsService.getPublicSetting("SITE_SLOGAN", String(TENANT_B))).toBeUndefined();

    // Deleting a setting in tenant-b leaves tenant-a untouched
    unwrapResult(
      await kernel.adapter.system.preferences.delete("SITE_NAME", {
        scope: "system",
        tenantId: TENANT_B,
      }),
      "delete SITE_NAME tenant-b",
    );
    const alphaRawPref = unwrapResult(
      await kernel.adapter.system.preferences.get("SITE_NAME", {
        scope: "system",
        tenantId: TENANT_A,
      }),
      "get SITE_NAME tenant-a",
    );
    expect(alphaRawPref).toBe("Alpha Portal");

    // 2. CacheService tenant partitioning (identical cache key must never cross tenants)
    await cacheService.set(
      "shared:entry:key",
      { secret: "alpha-only-payload" },
      60,
      String(TENANT_A),
    );
    await cacheService.set(
      "shared:entry:key",
      { secret: "beta-only-payload" },
      60,
      String(TENANT_B),
    );
    expect(
      await cacheService.get<{ secret: string }>("shared:entry:key", String(TENANT_A)),
    ).toEqual({
      secret: "alpha-only-payload",
    });
    expect(
      await cacheService.get<{ secret: string }>("shared:entry:key", String(TENANT_B)),
    ).toEqual({
      secret: "beta-only-payload",
    });
    await cacheService.delete("shared:entry:key", String(TENANT_B));
    expect(
      await cacheService.get<{ secret: string }>("shared:entry:key", String(TENANT_A)),
    ).toEqual({
      secret: "alpha-only-payload",
    });

    // 3. Collection CRUD, revisions, temporal reads (asOf), drafts, and warm read-through caches
    const entryA = await kernel.createEntry<ArticleEntry>(
      ARTICLES_COLLECTION,
      {
        title: "Alpha Confidential v1",
        body: "Alpha body v1",
        slug: "confidential",
        status: StatusTypes.publish,
      },
      { tenantId: TENANT_A },
    );
    await waitMs(5);
    await kernel.updateEntry<ArticleEntry>(
      ARTICLES_COLLECTION,
      entryA._id,
      { title: "Alpha Confidential v2", body: "Alpha body v2" },
      { tenantId: TENANT_A },
    );

    const draftA = unwrapResult<ContentDraft>(
      await kernel.drafts.saveDraft(
        ARTICLES_COLLECTION,
        { entryId: entryA._id, data: { title: "Alpha Secret Draft" } },
        { user, tenantId: TENANT_A },
      ),
      "saveDraft tenant-a",
    );

    // Warm tenant-a point-read cache (bypassCache: false)
    const warmReadA = (await kernel.collections.findById(ARTICLES_COLLECTION, entryA._id, {
      user,
      tenantId: TENANT_A,
    })) as { success: boolean; data?: ArticleEntry | null };
    expect(warmReadA.success).toBe(true);
    expect(warmReadA.data?.title).toBe("Alpha Confidential v2");

    // Tenant B point-read (even with cache active) MUST return null
    const crossCachedRead = (await kernel.collections.findById(ARTICLES_COLLECTION, entryA._id, {
      user,
      tenantId: TENANT_B,
    })) as { success: boolean; data?: ArticleEntry | null };
    expect(crossCachedRead.success).toBe(true);
    expect(crossCachedRead.data).toBeNull();

    // Tenant B temporal read (`asOf: 1`) MUST return null
    const crossAsOfRead = (await kernel.collections.findById(ARTICLES_COLLECTION, entryA._id, {
      user,
      tenantId: TENANT_B,
      asOf: 1,
    })) as { success: boolean; data?: ArticleEntry | null };
    expect(crossAsOfRead.success).toBe(true);
    expect(crossAsOfRead.data).toBeNull();

    // Tenant B cross-tenant update MUST fail and leave Tenant A untouched
    const crossUpdateRes = (await kernel.collections.update(
      ARTICLES_COLLECTION,
      entryA._id,
      { title: "Corrupted By Tenant B" },
      { user, tenantId: TENANT_B },
    )) as { success: boolean };
    expect(crossUpdateRes.success).toBe(false);

    // Tenant B cross-tenant soft & permanent delete MUST leave Tenant A's row alive and undeleted
    await kernel.collections.delete(ARTICLES_COLLECTION, entryA._id, {
      user,
      tenantId: TENANT_B,
    });
    await kernel.collections.delete(ARTICLES_COLLECTION, entryA._id, {
      user,
      tenantId: TENANT_B,
      permanent: true,
    });
    expect(await kernel.countEntries(ARTICLES_COLLECTION, { tenantId: TENANT_A })).toBe(1);

    // Tenant B cross-tenant revision read & restore MUST fail closed at the DB revision boundary
    const crossRevGet = unwrapResult(
      await kernel.adapter.content.revisions.get(entryA._id as DatabaseId, 1, {
        tenantId: TENANT_B,
      }),
      "cross-tenant revisions.get",
    );
    expect(crossRevGet).toBeNull();

    const crossRevHistory = unwrapResult<{ items: unknown[] }>(
      await kernel.adapter.content.revisions.getHistory(entryA._id as DatabaseId, {
        tenantId: TENANT_B,
      }),
      "cross-tenant revisions.getHistory",
    );
    expect(crossRevHistory.items).toHaveLength(0);

    await expect(
      kernel.collections.restoreRevision(ARTICLES_COLLECTION, entryA._id, 1, {
        user,
        tenantId: TENANT_B,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Tenant B cross-tenant draft read and promotion MUST fail
    const crossDraftRead = unwrapResult(
      await kernel.drafts.getDraft(ARTICLES_COLLECTION, entryA._id, {
        user,
        tenantId: TENANT_B,
      }),
      "cross-tenant getDraft",
    );
    expect(crossDraftRead).toBeNull();

    await expect(
      kernel.drafts.promoteDraft(ARTICLES_COLLECTION, String(draftA._id), {
        user,
        tenantId: TENANT_B,
        status: StatusTypes.publish,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Verify Tenant A's live row and staged draft remained 100% intact after every attack
    CollectionsNamespace.evictRequestCache();
    const intactA = await kernel.getEntry<ArticleEntry>(ARTICLES_COLLECTION, entryA._id, {
      tenantId: TENANT_A,
    });
    expect(intactA?.title).toBe("Alpha Confidential v2");
    expect(intactA?.body).toBe("Alpha body v2");

    const intactDraftA = unwrapResult(
      await kernel.drafts.getDraft(ARTICLES_COLLECTION, entryA._id, {
        user,
        tenantId: TENANT_A,
      }),
      "verify draft-a intact",
    );
    expect(intactDraftA?._id).toBe(draftA._id);
  });

  it("cascade-deletes tenant-b via TenantService while preserving 100% of tenant-a's footprint", async () => {
    await tenantService.deleteTenant(String(TENANT_B), kernel.adapter);

    // Tenant B record, users, sessions, and preferences are purged
    expect(await tenantService.getTenant(String(TENANT_B))).toBeNull();
    const usersB = unwrapResult(
      await kernel.adapter.auth.getAllUsers({}, { tenantId: TENANT_B }),
      "users tenant-b post-delete",
    );
    expect(usersB).toHaveLength(0);

    const sessionsB = unwrapResult(
      await kernel.adapter.auth.getAllActiveSessions({ tenantId: TENANT_B }),
      "sessions tenant-b post-delete",
    );
    expect(sessionsB).toHaveLength(0);

    // Tenant A record, user, preference, and articles survive completely intact
    const tenantA = await tenantService.getTenant(String(TENANT_A));
    expect(tenantA?._id).toBe(TENANT_A);
    const usersA = unwrapResult(
      await kernel.adapter.auth.getAllUsers({}, { tenantId: TENANT_A }),
      "users tenant-a post-delete",
    );
    expect(usersA).toHaveLength(1);
    expect(await kernel.countEntries(ARTICLES_COLLECTION, { tenantId: TENANT_A })).toBe(1);
  });
});

// ============================================================================
// 3. Real Backup → Corrupt/Wipe → Restore Round-Trip (Strictly Isolated os.tmpdir)
// ============================================================================

describe("Kernel: Real Backup → Corrupt/Wipe → Restore Round-Trip (Isolated os.tmpdir)", () => {
  const BACKUP_PASSPHRASE = "kernel-dr-passphrase-2026-strictly-isolated-32bytes!";
  let tempRoot: string;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-kernel-backup-"));
  });

  afterAll(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("executes file-backed SQLite hot backup (VACUUM INTO) + SCHB3 AAD encryption → wipe/corrupt → decrypt & restore with 100% JSON & Unicode integrity", async () => {
    const liveDbPath = path.join(tempRoot, "live-store.sqlite");
    const snapshotDbPath = path.join(tempRoot, "hot-snapshot.sqlite");
    const encryptedArchivePath = path.join(tempRoot, "encrypted-dr-backup.schb3");
    const restoredDbPath = path.join(tempRoot, "restored-store.sqlite");
    const artifactAad = backupArtifactAad("database/sqlite-hot-snapshot.sqlite");
    const productsSchema = buildProductsSchema();
    const productsTable = collectionTableName(PRODUCTS_COLLECTION);

    const seededProducts: Array<Omit<ProductEntry, "_id" | "createdAt" | "updatedAt">> = [
      {
        sku: "SKU-UNICODE-001",
        title: "Überraschung — 日本語 / العربية / 한국어 🚀✨",
        price: 12999,
        status: StatusTypes.publish,
        specs: {
          dimensions: { widthCm: 42.5, heightCm: 18.25, units: "metric" },
          tags: ["enterprise", "unicode-日本語", "rtl-العربية"],
          flags: { certified: true, deprecated: false, nullableNote: null },
          matrix: [
            { tier: "pro", seats: 10 },
            { tier: "enterprise", seats: 500 },
          ],
        },
      },
      {
        sku: "SKU-SQLI-SAFE-002",
        title: "O'Brien's \"Quote\" & '; DROP TABLE collection_products; --",
        price: 4900,
        status: StatusTypes.draft,
        specs: {
          multiline: "Line 1\nLine 2\tTabbed\r\nLine 3",
          specialChars: "%_\\$[]{}`~",
        },
      },
    ];

    const liveAdapter = new SQLiteAdapter();
    let restoredAdapter: SQLiteAdapter | null = null;
    try {
      unwrapResult(await liveAdapter.connect(liveDbPath), "connect live temp SQLite");
      await (liveAdapter as unknown as { provision: () => Promise<void> }).provision();
      await liveAdapter.createModel(productsSchema);

      // Seed collection rows, system preferences, and roles into the live file-backed SQLite DB
      const insertedIds: string[] = [];
      for (const product of seededProducts) {
        const created = unwrapResult(
          await liveAdapter.crud.insert<ProductEntry>(productsTable, product as never, {
            tenantId: null,
          }),
          `insert ${product.sku}`,
        );
        insertedIds.push(created._id);
      }
      unwrapResult(
        await liveAdapter.system.preferences.set("SITE_NAME", "Disaster Recovery CMS 🚀", {
          scope: "system",
          tenantId: null,
        }),
        "set SITE_NAME preference",
      );
      unwrapResult(
        await liveAdapter.crud.insert(
          "roles",
          {
            name: "dr-auditor",
            description: "Read-only DR auditor — Prüfrolle",
            permissions: ["content:read", "backup:read"],
            isAdmin: false,
          } as never,
          { tenantId: null },
        ),
        "insert role",
      );

      // 1. Hot SQLite snapshot via VACUUM INTO + AAD-bound AES-256-GCM (SCHB3) archive sealing
      await liveAdapter.raw.execute("VACUUM INTO ?", [snapshotDbPath]);
      const rawSnapshotBytes = await fs.readFile(snapshotDbPath);
      expect(rawSnapshotBytes.byteLength).toBeGreaterThan(4096);
      expect(rawSnapshotBytes.subarray(0, 15).toString("ascii")).toBe("SQLite format 3");

      const sealedEnvelope = await encryptBackupData(
        rawSnapshotBytes.toString("base64"),
        BACKUP_PASSPHRASE,
        artifactAad,
      );
      expect(sealedEnvelope.subarray(0, 5).toString("ascii")).toBe("SCHB3");
      await fs.writeFile(encryptedArchivePath, sealedEnvelope);

      // Verify fail-closed security on the sealed archive (wrong key, wrong AAD, single-byte flip)
      await expect(
        decryptBackupData(
          sealedEnvelope,
          "wrong-passphrase-must-fail-closed-32bytes!",
          artifactAad,
        ),
      ).rejects.toThrow(/decryption failed/i);
      await expect(
        decryptBackupData(
          sealedEnvelope,
          BACKUP_PASSPHRASE,
          backupArtifactAad("database/other-file.sqlite"),
        ),
      ).rejects.toThrow(/decryption failed/i);
      const tampered = Buffer.from(sealedEnvelope);
      tampered[tampered.length - 20] ^= 0xff;
      await expect(decryptBackupData(tampered, BACKUP_PASSPHRASE, artifactAad)).rejects.toThrow(
        /decryption failed/i,
      );

      // 2. Destructively wipe & corrupt the live DB
      unwrapResult(
        await liveAdapter.crud.deleteMany(
          productsTable,
          {} as never,
          {
            tenantId: null,
            permanent: true,
            confirmWipe: true,
          } as never,
        ),
        "wipe live products",
      );
      await liveAdapter.raw.execute("DELETE FROM roles");
      await liveAdapter.raw.execute("DELETE FROM system_preferences");
      expect(
        unwrapResult(
          await liveAdapter.crud.count(productsTable, {} as never, { tenantId: null }),
          "count after wipe",
        ),
      ).toBe(0);

      await liveAdapter.disconnect();

      // 3. Decrypt sealed backup archive and restore into fresh SQLite file
      const diskEnvelope = await fs.readFile(encryptedArchivePath);
      const decryptedBase64 = await decryptBackupData(diskEnvelope, BACKUP_PASSPHRASE, artifactAad);
      const restoredBytes = Buffer.from(decryptedBase64, "base64");
      expect(restoredBytes.equals(rawSnapshotBytes)).toBe(true);
      await fs.writeFile(restoredDbPath, restoredBytes);

      // 4. Reconnect fresh SQLiteAdapter against restored file and assert 100% row + JSON + Unicode parity
      restoredAdapter = new SQLiteAdapter();
      unwrapResult(await restoredAdapter.connect(restoredDbPath), "connect restored SQLite");
      await restoredAdapter.createModel(productsSchema);

      const restoredProducts = unwrapResult(
        await restoredAdapter.crud.findMany<ProductEntry>(productsTable, {} as never, {
          tenantId: null,
        }),
        "findMany restored products",
      );
      expect(restoredProducts).toHaveLength(2);

      const restoredUnicode = restoredProducts.find((p) => p._id === insertedIds[0]);
      expect(restoredUnicode?.sku).toBe("SKU-UNICODE-001");
      expect(restoredUnicode?.title).toBe("Überraschung — 日本語 / العربية / 한국어 🚀✨");
      expect(restoredUnicode?.price).toBe(12999);
      expect(restoredUnicode?.specs).toEqual(seededProducts[0].specs);

      const restoredSqli = restoredProducts.find((p) => p._id === insertedIds[1]);
      expect(restoredSqli?.title).toBe(seededProducts[1].title);
      expect(restoredSqli?.specs).toEqual(seededProducts[1].specs);

      const restoredSiteName = unwrapResult(
        await restoredAdapter.system.preferences.get("SITE_NAME", {
          scope: "system",
          tenantId: null,
        }),
        "get restored SITE_NAME",
      );
      expect(restoredSiteName).toBe("Disaster Recovery CMS 🚀");

      const restoredRoles = unwrapResult(
        await restoredAdapter.crud.findMany<
          BaseEntity & {
            name: string;
            description?: string;
            permissions?: string[];
          }
        >("roles", {} as never, { tenantId: null }),
        "findMany restored roles",
      );
      expect(restoredRoles).toHaveLength(1);
      expect(restoredRoles[0].name).toBe("dr-auditor");
      expect(restoredRoles[0].description).toBe("Read-only DR auditor — Prüfrolle");
      expect(restoredRoles[0].permissions).toEqual(["content:read", "backup:read"]);
    } finally {
      if (liveAdapter.isConnected()) await liveAdapter.disconnect();
      if (restoredAdapter?.isConnected()) await restoredAdapter.disconnect();
    }
  });

  it("executes ContentPackageService full export → disk archive → complete table wipe → validate/plan/apply restore round-trip", async () => {
    const pkgDir = path.join(tempRoot, "content-pkg-backup");
    let kernel: KernelHarness | undefined;
    try {
      kernel = await createKernelHarness({
        schemas: [buildArticlesSchema(), buildAuthorsSchema()],
        tenantId: null,
        bindGlobals: true,
      });

      const adminId = "dr-pkg-admin" as DatabaseId;
      unwrapResult(
        await kernel.adapter.crud.insert(
          "auth_users",
          {
            _id: adminId,
            email: "dr-admin@svelty.test",
            username: "dr-admin",
            role: "admin",
            isAdmin: true,
            tenantId: null,
          } as never,
          { tenantId: null },
        ),
        "seed dr admin user",
      );

      // Seed multi-collection content with nested JSON + Unicode
      await kernel.createEntry<ArticleEntry>(ARTICLES_COLLECTION, {
        title: "Multilingual Article — 東京 & München 🎯",
        body: "Body with nested JSON metadata and Unicode.",
        slug: "tokyo-muenchen",
        syncId: "sync-dr-art-1",
        status: StatusTypes.publish,
        metadata: {
          i18n: { de: "München", ja: "東京", rtl: "مرحبا" },
          metrics: { score: 98.5, tags: ["dr", "zero-loss"] },
        },
      });
      await kernel.createEntry<ArticleEntry>(ARTICLES_COLLECTION, {
        title: "Draft Release Notes",
        body: "Draft body preserved across restore.",
        slug: "draft-notes",
        syncId: "sync-dr-art-2",
        status: StatusTypes.draft,
        metadata: { draftOnly: true, nested: { a: [1, 2, 3] } },
      });
      await kernel.createEntry<AuthorEntry>(AUTHORS_COLLECTION, {
        name: "Dr. Grace Hopper — 計算機科学",
        bio: "Compiler pioneer",
        slug: "grace-hopper",
        syncId: "sync-dr-author-1",
        status: StatusTypes.publish,
      });

      // 1. Export real SQLite data via ContentPackageService and write artifact to isolated tempRoot
      const exported = await contentPackageService.runExport({
        collections: [ARTICLES_COLLECTION, AUTHORS_COLLECTION],
        userId: String(adminId),
      });
      expect(exported.manifest.resources[ARTICLES_COLLECTION]).toBe(2);
      expect(exported.manifest.resources[AUTHORS_COLLECTION]).toBe(1);

      await fs.mkdir(pkgDir, { recursive: true });
      const pkgFile = path.join(pkgDir, "package.json");
      await fs.writeFile(pkgFile, JSON.stringify(exported, null, 2), "utf8");

      // 2. Wipe both collection tables completely
      await kernel.adapter.raw.execute(`DELETE FROM "${collectionTableName(ARTICLES_COLLECTION)}"`);
      await kernel.adapter.raw.execute(`DELETE FROM "${collectionTableName(AUTHORS_COLLECTION)}"`);
      CollectionsNamespace.evictRequestCache();
      await cacheService.invalidateAll();

      expect(await kernel.countEntries(ARTICLES_COLLECTION)).toBe(0);
      expect(await kernel.countEntries(AUTHORS_COLLECTION)).toBe(0);

      // 3. Reload package from isolated temp directory, validate checksums, plan, and apply restore
      const reloadedPkg = JSON.parse(await fs.readFile(pkgFile, "utf8")) as ContentPackage;
      const validation = await contentPackageService.validateImport(reloadedPkg);
      expect(validation.valid).toBe(true);
      expect(validation.checksumsValid).toBe(true);

      const plan = await contentPackageService.planImport(reloadedPkg, {
        duplicateStrategy: "skip",
        userId: String(adminId),
      });
      expect(plan.summary.create).toBe(3);

      const applied = await contentPackageService.applyImport(plan.planId, {
        background: false,
        userId: String(adminId),
      });
      expect(applied.success).toBe(true);

      // 4. Verify 100% row + nested JSON + Unicode restoration
      const restoredArticles = unwrapResult(
        await kernel.adapter.crud.findMany<ArticleEntry>(
          collectionTableName(ARTICLES_COLLECTION),
          {} as never,
          { tenantId: null },
        ),
        "findMany restored articles",
      );
      expect(restoredArticles).toHaveLength(2);
      const tokyo = restoredArticles.find((a) => a.syncId === "sync-dr-art-1");
      expect(tokyo?.title).toBe("Multilingual Article — 東京 & München 🎯");
      expect(tokyo?.status).toBe(StatusTypes.publish);
      expect(tokyo?.metadata).toEqual({
        i18n: { de: "München", ja: "東京", rtl: "مرحبا" },
        metrics: { score: 98.5, tags: ["dr", "zero-loss"] },
      });

      const restoredAuthors = unwrapResult(
        await kernel.adapter.crud.findMany<AuthorEntry>(
          collectionTableName(AUTHORS_COLLECTION),
          {} as never,
          { tenantId: null },
        ),
        "findMany restored authors",
      );
      expect(restoredAuthors).toHaveLength(1);
      expect(restoredAuthors[0].name).toBe("Dr. Grace Hopper — 計算機科学");
    } finally {
      await kernel?.dispose();
    }
  });

  it("exercises BackupService createBackup, readBackupCollections, and path-traversal rejection in isolated storageDir", async () => {
    const storageDir = path.join(tempRoot, "backup-service-root");
    let kernel: KernelHarness | undefined;
    try {
      kernel = await createKernelHarness({
        schemas: [buildArticlesSchema()],
        tenantId: null,
        bindGlobals: true,
      });

      // Seed roles so BackupService exports non-empty roles NDJSON into encrypted archive
      unwrapResult(
        await kernel.adapter.crud.insert(
          "roles",
          {
            name: "content-editor",
            description: "Editorial role — Redakteur",
            permissions: ["content:read", "content:write"],
            isAdmin: false,
          } as never,
          { tenantId: null },
        ),
        "seed role for backupService",
      );

      // Path-traversal label MUST be rejected before touching disk
      const badLabel = await backupService.createBackup({
        storageDir,
        label: "../escape-attempt",
        background: false,
      });
      expect(badLabel.success).toBe(false);
      expect(badLabel.message).toMatch(/Invalid backup label/i);

      // Path containment helper rejects traversal & outside-root paths
      expect(await resolveBackupPath("../escape", storageDir)).toBeNull();
      const badValidation = await backupService.validateBackup("../escape", { storageDir });
      expect(badValidation.valid).toBe(false);

      // Encrypted backup into isolated temp storageDir succeeds and reads back via readBackupCollections
      const encBackup = await backupService.createBackup({
        storageDir,
        label: "kernel-encrypted-snap",
        encryptionKey: BACKUP_PASSPHRASE,
        background: false,
        tenantId: "global",
        userId: "kernel-admin",
      });
      expect(encBackup.success).toBe(true);
      expect(encBackup.backupPath).toBe(path.join(storageDir, "kernel-encrypted-snap"));

      const decryptedCollections = await backupService.readBackupCollections(
        "kernel-encrypted-snap",
        {
          storageDir,
          decryptionKey: BACKUP_PASSPHRASE,
        },
      );
      const rolesArtifact = decryptedCollections.find((c) => c.collection === "roles");
      expect(rolesArtifact).toBeDefined();
      expect(rolesArtifact?.entries.some((e) => e.name === "content-editor")).toBe(true);

      // Wrong decryption key MUST fail closed
      await expect(
        backupService.readBackupCollections("kernel-encrypted-snap", {
          storageDir,
          decryptionKey: "wrong-decryption-key-must-fail-closed!",
        }),
      ).rejects.toThrow(/decryption failed/i);

      // Restore without confirmed: true MUST fail closed
      const unconfirmedRestore = await backupService.restoreBackup("kernel-encrypted-snap", {
        confirmed: false,
        storageDir,
      });
      expect(unconfirmedRestore.success).toBe(false);
      expect(unconfirmedRestore.message).toMatch(/explicit confirmation/i);
    } finally {
      await kernel?.dispose();
    }
  });
});

// ============================================================================
// 4. Real Extension Archive (.zip) Install → Tamper Rejection → Rollback → Sandbox
// ============================================================================

describe("Kernel: Real Extension .zip Install, Tamper Rejection, Rollback & SQLite Sandbox", () => {
  interface HostedArchiveEntry {
    meta: Omit<MarketplacePlugin, "files">;
    zipPath: string;
  }

  let tempRoot: string;
  let workspaceDir: string;
  let archivesDir: string;
  let httpServer: Server;
  let serverOrigin: string;
  let disposeEgressAllow: (() => void) | null = null;
  let originalBaseUrl = "";
  let originalBaseOrigin = "";
  const registry = new Map<string, HostedArchiveEntry>();
  let kernel: KernelHarness;

  const registerZipPackage = async (
    id: string,
    files: Record<string, string>,
    overrides: {
      checksum?: string;
      installPath?: string;
      version?: string;
      tamperAfterHash?: { file: string; mutatedContent: string };
    } = {},
  ): Promise<string> => {
    const authenticChecksum = overrides.checksum ?? (await hashPackageFiles(files));
    const zipFiles = overrides.tamperAfterHash
      ? { ...files, [overrides.tamperAfterHash.file]: overrides.tamperAfterHash.mutatedContent }
      : files;
    const zipBuf = buildZipArchive(zipFiles);
    // Verify genuine PKZIP signature on disk
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);

    const zipPath = path.join(archivesDir, `${id}-${overrides.version ?? "1.0.0"}.zip`);
    await fs.writeFile(zipPath, zipBuf);

    registry.set(id, {
      zipPath,
      meta: {
        id,
        name: `Kernel Test ${id}`,
        type: "plugin",
        description: "Isolated kernel test extension archive",
        author: "SveltyCMS Kernel Test",
        version: overrides.version ?? "1.0.0",
        license: "free",
        downloads: 1,
        rating: 5,
        tags: ["kernel-test"],
        requiresSveltyCMS: ">=0.0.1",
        installPath: overrides.installPath ?? `src/plugins/${id}`,
        updatedAt: nowISODateString(),
        checksum: authenticChecksum,
        downloadUrl: `${serverOrigin}/api/download/${encodeURIComponent(id)}`,
      },
    });
    return authenticChecksum;
  };

  const pathExists = async (target: string): Promise<boolean> => {
    try {
      await fs.access(target);
      return true;
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-kernel-ext-"));
    workspaceDir = path.join(tempRoot, "isolated-workspace");
    archivesDir = path.join(tempRoot, "zip-archives");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(archivesDir, { recursive: true });

    // Start real loopback HTTP marketplace server serving extracted .zip archives
    httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pkgMatch = /^\/api\/packages\/([^/]+)$/.exec(url.pathname);
      const dlMatch = /^\/api\/download\/([^/]+)$/.exec(url.pathname);

      const handle = async () => {
        if (pkgMatch) {
          const id = decodeURIComponent(pkgMatch[1]);
          const hosted = registry.get(id);
          if (!hosted) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...hosted.meta, files: {} }));
          return;
        }
        if (dlMatch) {
          const id = decodeURIComponent(dlMatch[1]);
          const hosted = registry.get(id);
          if (!hosted) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Not found" }));
            return;
          }
          const zipBytes = await fs.readFile(hosted.zipPath);
          const unpackedFiles = extractZipArchive(zipBytes);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...hosted.meta, files: unpackedFiles }));
          return;
        }
        res.writeHead(404);
        res.end();
      };

      void handle().catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind loopback marketplace test server");
    }
    serverOrigin = `http://127.0.0.1:${addr.port}`;
    disposeEgressAllow = allowTestEgressOrigin(serverOrigin);

    const mutableClient = marketplace as unknown as { baseUrl: string; baseOrigin: string };
    originalBaseUrl = mutableClient.baseUrl;
    originalBaseOrigin = mutableClient.baseOrigin;
    mutableClient.baseUrl = `${serverOrigin}/api`;
    mutableClient.baseOrigin = serverOrigin;

    // Boot real :memory: SQLite kernel for sandbox execution tests
    kernel = await createKernelHarness({
      schemas: [
        buildArticlesSchema(),
        {
          _id: "plugin_analytics_events",
          name: "plugin_analytics_events",
          slug: "plugin_analytics_events",
          fields: [
            {
              db_fieldName: "eventName",
              label: "Event Name",
              widget: { Name: "Input" },
              type: "string",
            },
            { db_fieldName: "count", label: "Count", widget: { Name: "Number" }, type: "number" },
          ],
        } as Schema,
      ],
      tenantId: null,
      bindGlobals: false,
    });
  });

  afterAll(async () => {
    const mutableClient = marketplace as unknown as { baseUrl: string; baseOrigin: string };
    if (originalBaseUrl) mutableClient.baseUrl = originalBaseUrl;
    if (originalBaseOrigin) mutableClient.baseOrigin = originalBaseOrigin;
    disposeEgressAllow?.();
    await new Promise<void>((resolve) => {
      httpServer?.close(() => resolve());
    });
    await kernel?.dispose();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("installs a valid .zip extension atomically into isolated workspace and sanitizes SVG payloads", async () => {
    const files: Record<string, string> = {
      "index.ts":
        'export const pluginId = "clean-metrics";\nexport function score(n: number): number { return n * 2; }\n',
      "manifest.json": JSON.stringify({ id: "clean-metrics", version: "1.0.0" }, null, 2),
      "badge.svelte":
        '<script lang="ts">\n  let { html = "" } = $props();\n</script>\n<div>{@html sanitizeHtml(html)}</div>\n',
      "icon.svg":
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert("xss")</script><circle cx="5" cy="5" r="4"/></svg>',
    };

    const expectedChecksum = await registerZipPackage("clean-metrics", files);
    const installed = await installPlugin("clean-metrics", {
      cwd: workspaceDir,
      expectedChecksum,
    });
    expect(installed.id).toBe("clean-metrics");

    const targetDir = path.join(workspaceDir, "src", "plugins", "clean-metrics");
    expect(await fs.readFile(path.join(targetDir, "index.ts"), "utf8")).toBe(files["index.ts"]);
    expect(await fs.readFile(path.join(targetDir, "manifest.json"), "utf8")).toBe(
      files["manifest.json"],
    );

    // SVG sanitizer MUST strip embedded <script> while retaining safe SVG vector geometry
    const installedSvg = await fs.readFile(path.join(targetDir, "icon.svg"), "utf8");
    expect(installedSvg).not.toMatch(/<script/i);
    expect(installedSvg).not.toContain('alert("xss")');
    expect(installedSvg).toContain("<circle");
  });

  it("rejects tampered, malicious-code, path-traversal, and dotfile .zip archives fail-closed with zero leftover files", async () => {
    // 1. Single-byte tampered .zip archive (checksum mismatch)
    await registerZipPackage(
      "tampered-ext",
      { "index.ts": 'export const ok = "authentic";' },
      { tamperAfterHash: { file: "index.ts", mutatedContent: 'export const ok = "tampered!";' } },
    );
    await expect(installPlugin("tampered-ext", { cwd: workspaceDir })).rejects.toThrow(
      /Checksum mismatch/,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "plugins", "tampered-ext"))).toBe(false);

    // 2. Malicious code .zip archive (valid checksum, caught by static scanner before any disk write)
    await registerZipPackage("evil-shell-ext", {
      "index.ts":
        'import cp from "node:child_process";\nexport const run = () => cp.execSync("id");\n',
    });
    await expect(installPlugin("evil-shell-ext", { cwd: workspaceDir })).rejects.toThrow(
      /\[Security Violation\].*static security scan/,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "plugins", "evil-shell-ext"))).toBe(
      false,
    );

    // 3. Direct DB/private-config bypass attempt in .zip archive
    await registerZipPackage("evil-db-ext", {
      "index.ts":
        'import { dbAdapter } from "@databases/db";\nexport const leak = () => dbAdapter;\n',
    });
    await expect(installPlugin("evil-db-ext", { cwd: workspaceDir })).rejects.toThrow(
      /\[Security Violation\].*direct-db-import/,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "plugins", "evil-db-ext"))).toBe(false);

    // 4. Path-traversal .zip archive (`../../escape.ts`)
    await registerZipPackage("traversal-ext", {
      "../../escaped-file.ts": "export const escaped = true;",
    });
    await expect(installPlugin("traversal-ext", { cwd: workspaceDir })).rejects.toThrow(
      /Invalid filename|escapes/,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "plugins", "traversal-ext"))).toBe(
      false,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "escaped-file.ts"))).toBe(false);

    // 5. Dotfile .zip archive (`.env`)
    await registerZipPackage("dotfile-ext", {
      ".env": "SECRET_KEY=pwned",
      "index.ts": "export const ok = true;",
    });
    await expect(installPlugin("dotfile-ext", { cwd: workspaceDir })).rejects.toThrow(
      /Dotfiles and hidden segments are forbidden/,
    );
    expect(await pathExists(path.join(workspaceDir, "src", "plugins", "dotfile-ext"))).toBe(false);
  });

  it("preserves prior installed version cleanly when an upgrade .zip fails validation, then upgrades cleanly on valid v2", async () => {
    const targetDir = path.join(workspaceDir, "src", "plugins", "rollback-ext");

    // 1. Clean v1.0.0 install
    await registerZipPackage(
      "rollback-ext",
      { "index.ts": 'export const version = "1.0.0";' },
      { version: "1.0.0" },
    );
    await installPlugin("rollback-ext", { cwd: workspaceDir });
    expect(await fs.readFile(path.join(targetDir, "index.ts"), "utf8")).toBe(
      'export const version = "1.0.0";',
    );

    // 2. Broken v2.0.0 archive (disallowed .exe binary inside archive fails during staging)
    await registerZipPackage(
      "rollback-ext",
      {
        "index.ts": 'export const version = "2.0.0-broken";',
        "dropper.exe": "MZ-fake-binary",
      },
      { version: "2.0.0" },
    );
    await expect(installPlugin("rollback-ext", { cwd: workspaceDir })).rejects.toThrow(
      /Disallowed file extension/,
    );

    // Original v1.0.0 MUST remain untouched with zero broken artifacts
    expect(await fs.readFile(path.join(targetDir, "index.ts"), "utf8")).toBe(
      'export const version = "1.0.0";',
    );
    expect(await pathExists(path.join(targetDir, "dropper.exe"))).toBe(false);

    // 3. Valid v2.0.0 archive swaps atomically into place
    await registerZipPackage(
      "rollback-ext",
      { "index.ts": 'export const version = "2.0.0";' },
      { version: "2.0.0" },
    );
    await installPlugin("rollback-ext", { cwd: workspaceDir });
    expect(await fs.readFile(path.join(targetDir, "index.ts"), "utf8")).toBe(
      'export const version = "2.0.0";',
    );
  });

  it("enforces createScopedDbAdapter & wrapHook (createSandboxedContext) against real :memory: SQLite: allows scoped db.crud while denying db.auth, db.system, db.queryBuilder, and protected tables", async () => {
    // Seed real data in SQLite across articles, auth_users, and system_preferences
    const article = await kernel.createEntry<ArticleEntry>(ARTICLES_COLLECTION, {
      title: "Public Sandbox Article",
      slug: "public-sandbox-article",
      status: StatusTypes.publish,
    });
    unwrapResult(
      await kernel.adapter.auth.createUser({
        email: "vault-admin@svelty.test",
        username: "vault-admin",
        role: "admin",
        isAdmin: true,
        tenantId: null,
      }),
      "seed vault user",
    );
    unwrapResult(
      await kernel.adapter.system.preferences.set("SITE_NAME", "Vault CMS", {
        scope: "system",
        tenantId: null,
      }),
      "seed vault setting",
    );

    // Manifest attempting to claim protected collection MUST fail closed at registration
    expect(() =>
      validatePluginManifest("rogue-plugin", {
        sandbox: { collections: { read: ["users"] } },
      }),
    ).toThrow(/\[Security Violation\].*protected collection/);

    const manifest: PluginRuntimeManifest = {
      capabilities: ["db:read", "db:write", "network:fetch", "file:read"],
      sandbox: {
        collections: {
          read: [collectionTableName(ARTICLES_COLLECTION)],
        },
        net: { allowHosts: ["api.sveltycms.com", "*.trusted.test"] },
        fs: { readPaths: [workspaceDir] },
        env: ["QUIET"],
      },
    };

    const { adapter: scopedDb, stats } = createScopedDbAdapter(
      kernel.adapter,
      "analytics",
      manifest,
    );

    // 1. ALLOWED: Scoped db.crud reads allowed collection from REAL SQLite
    const articlesRead = unwrapResult(
      await scopedDb.crud.findMany<ArticleEntry>(
        collectionTableName(ARTICLES_COLLECTION),
        {} as never,
        {
          tenantId: null,
        },
      ),
      "sandboxed findMany articles",
    );
    expect(articlesRead.map((a) => a._id)).toContain(article._id);

    // 2. ALLOWED: Scoped db.crud writes & reads plugin-prefixed table in REAL SQLite
    const insertedEvent = unwrapResult(
      await scopedDb.crud.insert<{ _id: string; eventName: string; count: number } & BaseEntity>(
        "plugin_analytics_events",
        { eventName: "page_view", count: 42 } as never,
        { tenantId: null },
      ),
      "sandboxed insert plugin_analytics_events",
    );
    expect(insertedEvent.eventName).toBe("page_view");
    expect(insertedEvent.count).toBe(42);

    const eventsCount = unwrapResult(
      await scopedDb.crud.count("plugin_analytics_events", {} as never, { tenantId: null }),
      "sandboxed count plugin_analytics_events",
    );
    expect(eventsCount).toBe(1);
    expect(stats.queryCount).toBe(3);

    // 3. DENIED: Direct access to db.auth, db.system, db.queryBuilder, db.raw, db.content, db.media, db.transaction
    const forbiddenNamespaces = [
      "auth",
      "system",
      "queryBuilder",
      "raw",
      "content",
      "media",
      "transaction",
    ] as const;
    for (const ns of forbiddenNamespaces) {
      expect(() => (scopedDb as unknown as Record<string, unknown>)[ns]).toThrow(
        new RegExp(`\\[Security Violation\\].*denied access to dbAdapter\\.${ns}`),
      );
    }

    // 4. DENIED: Protected auth/system collections via db.crud
    for (const protectedTable of [
      "users",
      "sessions",
      "tokens",
      "roles",
      "system_settings",
      "private_settings",
      "audit_logs",
      "system_api_keys",
    ]) {
      expect(() => scopedDb.crud.findMany(protectedTable, {} as never)).toThrow(
        /denied access to protected collection/,
      );
    }

    // 5. DENIED: Writing outside plugin prefix, deleting without db:delete capability, reading undeclared collection
    expect(() =>
      scopedDb.crud.insert(collectionTableName(ARTICLES_COLLECTION), { title: "nope" } as never),
    ).toThrow(/can only write to collections prefixed/);
    expect(() =>
      scopedDb.crud.insert("plugin_other_events", { eventName: "cross" } as never),
    ).toThrow(/can only write to collections prefixed/);
    expect(() =>
      scopedDb.crud.delete("plugin_analytics_events", insertedEvent._id as DatabaseId),
    ).toThrow(/without "db:delete" capability/);
    expect(() => scopedDb.crud.findMany("unlisted_collection", {} as never)).toThrow(/denied read/);

    // 6. Real wrapHook() & wrapSSRHook() execute internal `createSandboxedContext` against real SQLite
    const baseContext: PluginContext = {
      collectionSchema: buildArticlesSchema(),
      dbAdapter: kernel.adapter,
      language: "en",
      tenantId: "default",
      user: kernel.defaultUser as unknown as User,
    };

    let observedSandboxDeniedAuth = false;
    let observedSandboxDeniedSystem = false;
    let observedSandboxDeniedQb = false;
    let observedCrudInsertedId = "";

    const wrappedAfterSave = wrapHook(
      "analytics",
      "afterSave",
      async (sandboxedCtx) => {
        // Inside createSandboxedContext, dbAdapter.crud works on real SQLite
        const inserted = unwrapResult(
          await sandboxedCtx.dbAdapter.crud.insert<
            { _id: string; eventName: string; count: number } & BaseEntity
          >("plugin_analytics_events", { eventName: "hook_triggered", count: 7 } as never, {
            tenantId: null,
          }),
          "hook insert",
        );
        observedCrudInsertedId = inserted._id;

        // While auth, system, and queryBuilder throw Security Violation
        try {
          void sandboxedCtx.dbAdapter.auth;
        } catch (err) {
          observedSandboxDeniedAuth =
            err instanceof Error && err.message.includes("denied access to dbAdapter.auth");
        }
        try {
          void sandboxedCtx.dbAdapter.system;
        } catch (err) {
          observedSandboxDeniedSystem =
            err instanceof Error && err.message.includes("denied access to dbAdapter.system");
        }
        try {
          void sandboxedCtx.dbAdapter.queryBuilder;
        } catch (err) {
          observedSandboxDeniedQb =
            err instanceof Error && err.message.includes("denied access to dbAdapter.queryBuilder");
        }
      },
      baseContext,
      manifest,
    );

    await wrappedAfterSave!(baseContext, ARTICLES_COLLECTION, article);
    expect(observedCrudInsertedId).toBeTruthy();
    expect(observedSandboxDeniedAuth).toBe(true);
    expect(observedSandboxDeniedSystem).toBe(true);
    expect(observedSandboxDeniedQb).toBe(true);

    // Confirm the hook's real SQLite insert persisted durably
    const persistedEvents = unwrapResult(
      await kernel.adapter.crud.findMany<
        { _id: string; eventName: string; count: number } & BaseEntity
      >("plugin_analytics_events", {} as never, { tenantId: null }),
      "verify hook insert in SQLite",
    );
    expect(persistedEvents.map((e) => e.eventName).sort()).toEqual(["hook_triggered", "page_view"]);

    // wrapHook("beforeSave") error boundary catches sandbox violation & preserves original payload untouched
    const originalPayload = { title: "Untouched By Rogue Hook" };
    const rogueBeforeSave = wrapHook(
      "analytics",
      "beforeSave",
      async (sandboxedCtx) => {
        void sandboxedCtx.dbAdapter.auth;
        return { title: "Mutated" };
      },
      baseContext,
      manifest,
    );
    const safeResult = await rogueBeforeSave!(baseContext, ARTICLES_COLLECTION, originalPayload);
    expect(safeResult).toEqual(originalPayload);

    // wrapSSRHook error boundary isolates violations and returns []
    const rogueSsrHook = wrapSSRHook(
      "analytics",
      async (sandboxedCtx) => {
        void sandboxedCtx.dbAdapter.system;
        return [{ entryId: "x", data: {}, updatedAt: nowISODateString() }];
      },
      baseContext,
      manifest,
    );
    expect(await rogueSsrHook(baseContext, [])).toEqual([]);

    // 7. Network, FS, and Env sandbox guards
    expect(
      assertPluginNetworkAllowed("analytics", "https://sub.trusted.test/v1", manifest).hostname,
    ).toBe("sub.trusted.test");
    expect(() =>
      assertPluginNetworkAllowed("analytics", "https://evil.exfil.example/steal", manifest),
    ).toThrow(/allowHosts/);
    expect(
      assertPluginFsAllowed(
        "analytics",
        path.join(workspaceDir, "src", "plugins", "clean-metrics", "index.ts"),
        "read",
        manifest,
      ),
    ).toContain("clean-metrics");
    expect(() =>
      assertPluginFsAllowed("analytics", path.join(os.tmpdir(), "outside.txt"), "read", manifest),
    ).toThrow(/outside sandbox roots/);
    expect(() => readSandboxedEnv("analytics", "JWT_SECRET_KEY", manifest)).toThrow(
      /undeclared environment variable/,
    );
    expect(readSandboxedEnv("analytics", "QUIET", manifest)).toBe("true");
  });
});
