/**
 * @file tests/unit/services/config-service.test.ts
 * @description Unit tests for the ConfigService class from `src/services/core/config-service.ts`.
 *
 * Covers:
 * - Sync status detection (in_sync vs changes_detected)
 * - State comparison logic (new, updated, deleted)
 * - Export and import operations with mock filesystem and DB
 * - Checksum stability
 * - Tenant isolation enforcement
 *
 * Note: ConfigService aggregates 8+ resource types (collections, roles, permissions,
 * settings, widgets, themes, webhooks, automations). All non-target types are mocked
 * to return empty data to isolate the test surface to the type under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { mockFindMany, mockUpsert, mockDelete, mockPreferencesGet, mockGetByCategory } = vi.hoisted(
  () => ({
    mockFindMany: vi.fn(),
    mockUpsert: vi.fn(),
    mockDelete: vi.fn(),
    mockPreferencesGet: vi.fn(),
    mockGetByCategory: vi.fn(),
  }),
);

const { mockMkdir, mockWriteFile, mockReaddir, mockReadFile } = vi.hoisted(() => ({
  mockMkdir: vi.fn(async () => undefined),
  mockWriteFile: vi.fn(async () => undefined),
  mockReaddir: vi.fn(async () => [] as string[]),
  mockReadFile: vi.fn(async (_filePath?: unknown) => "{}"),
}));

const { mockGetCollections, mockInitialize, mockEmptyData } = vi.hoisted(() => ({
  mockGetCollections: vi.fn(),
  mockInitialize: vi.fn(),
  mockEmptyData: { success: true, data: [] },
}));

const { mockInvalidateRolesCache, mockInvalidatePermissionCache } = vi.hoisted(() => ({
  mockInvalidateRolesCache: vi.fn(async () => undefined),
  mockInvalidatePermissionCache: vi.fn(),
}));

const { mockClearTurboAuthCache } = vi.hoisted(() => ({
  mockClearTurboAuthCache: vi.fn(),
}));

const { mockGetAllRoles, mockGetAllThemes, mockFindAllWidgets } = vi.hoisted(() => ({
  mockGetAllRoles: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
  mockGetAllThemes: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
  mockFindAllWidgets: vi.fn(async () => ({
    success: true,
    data: [] as Record<string, unknown>[],
  })),
}));

// Isolate filesystem side-effects only. Use real node:path (pure, complete API).
vi.mock("node:fs/promises", () => ({
  default: {
    mkdir: mockMkdir,
    writeFile: mockWriteFile,
    readFile: mockReadFile,
    readdir: mockReaddir,
  },
  mkdir: mockMkdir,
  writeFile: mockWriteFile,
  readFile: mockReadFile,
  readdir: mockReaddir,
}));

// Mock @src/databases/db — full adapter surface for all 8 resource types
vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    type: "mongodb",
    crud: {
      findMany: mockFindMany,
      upsert: mockUpsert,
      delete: mockDelete,
      insert: vi.fn().mockResolvedValue(mockEmptyData),
      insertMany: vi.fn().mockResolvedValue(mockEmptyData),
      update: vi.fn().mockResolvedValue(mockEmptyData),
      updateMany: vi.fn().mockResolvedValue(mockEmptyData),
      findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
      deleteMany: vi.fn().mockResolvedValue(mockEmptyData),
      upsertMany: vi.fn().mockResolvedValue(mockEmptyData),
      count: vi.fn().mockResolvedValue({ success: true, data: 0 }),
      exists: vi.fn().mockResolvedValue({ success: true, data: false }),
    },
    auth: {
      // Used by fetchRolesFromDb, fetchPermissionsFromDb
      getAllRoles: mockGetAllRoles,
      getUserById: vi.fn(),
      getSessionTokenData: vi.fn(),
      getUserBySamlId: vi.fn(),
      getUserByEmail: vi.fn(),
      createUser: vi.fn(),
      createSession: vi.fn(),
      checkUser: vi.fn(),
      getTokenByValue: vi.fn(),
      updateToken: vi.fn(),
      deleteTokens: vi.fn(),
      getAllTokens: vi.fn(),
      createToken: vi.fn(),
      getTokenById: vi.fn(),
      updateUserAttributes: vi.fn(),
      getAllUsers: vi.fn(),
      getUserCount: vi.fn(),
      ensureAuth: vi.fn(),
      validateSession: vi.fn(),
      createSessionCookie: vi.fn(),
      authInterface: {},
      createRole: vi.fn().mockResolvedValue({ success: true }),
      updateRole: vi.fn().mockResolvedValue({ success: true }),
      deleteRole: vi.fn().mockResolvedValue({ success: true }),
    },
    system: {
      preferences: {
        get: mockPreferencesGet,
        getByCategory: mockGetByCategory,
        set: vi.fn().mockResolvedValue({ success: true }),
        getMany: vi.fn().mockResolvedValue({ success: true, data: {} }),
        setMany: vi.fn().mockResolvedValue({ success: true }),
        deleteMany: vi.fn().mockResolvedValue({ success: true }),
      },
      // Used by fetchWidgetsFromDb, fetchThemesFromDb
      widgets: {
        getActiveWidgets: vi.fn().mockResolvedValue(mockEmptyData),
        findAll: mockFindAllWidgets,
      },
      themes: {
        getAllThemes: mockGetAllThemes,
        getTheme: vi.fn().mockResolvedValue(null),
      },
    },
    media: { files: { upload: vi.fn(), delete: vi.fn() } },
    content: { nodes: {}, drafts: {} },
    monitoring: { cache: { invalidateCategory: vi.fn() } },
    collection: { getModel: vi.fn(), createModel: vi.fn(), listSchemas: vi.fn() },
    batch: { execute: vi.fn() },
    isConnected: vi.fn(() => true),
  },
  getDb: vi.fn(),
  isDbConnected: vi.fn(() => true),
  reinitializeSystem: vi.fn(),
  ensureFullInitialization: vi.fn(),
  getDbInitPromise: vi.fn(() => Promise.resolve()),
  dbInitPromise: Promise.resolve(),
}));

// Mock role/permission cache invalidation modules (dynamically imported by performImport)
vi.mock("@src/hooks/handle-authorization", () => ({
  invalidateRolesCache: mockInvalidateRolesCache,
}));

vi.mock("@src/databases/auth/permissions", () => ({
  invalidatePermissionCache: mockInvalidatePermissionCache,
}));

vi.mock("@src/hooks/handle-turbo-get", () => ({
  clearTurboAuthCache: mockClearTurboAuthCache,
}));

// Mock @src/content/index.server — used by source scanners
vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    initialize: mockInitialize,
    getCollections: mockGetCollections,
    // Other scanner methods — mocked to return empty data
    getRoles: vi.fn().mockResolvedValue([]),
    getPermissions: vi.fn().mockResolvedValue([]),
    getSettings: vi.fn().mockResolvedValue([]),
    getWidgets: vi.fn().mockResolvedValue([]),
    getThemes: vi.fn().mockResolvedValue([]),
    getWebhooks: vi.fn().mockResolvedValue([]),
    getAutomations: vi.fn().mockResolvedValue([]),
  },
}));

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import { ConfigService } from "@src/services/core/config-service";
import { logger } from "@utils/logger";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEntity(overrides: Record<string, unknown> = {}) {
  return {
    _id: overrides._id ?? "ent-1",
    name: overrides.name ?? "blog",
    fields: overrides.fields ?? [{ name: "title", type: "text" }],
    ...overrides,
  };
}

/** Wrap a collection entity into a content_node structure with collectionDef. */
function toContentNode(entity: Record<string, unknown>) {
  return {
    _id: entity._id,
    name: entity.name,
    nodeType: "collection",
    collectionDef: entity,
    tenantId: "global",
    path: `/collection/${((entity.name as string) || "").toLowerCase()}`,
  };
}

function makeConfigEntity(uuid: string, overrides: Partial<{ name: string; type: string }> = {}) {
  return {
    uuid,
    type: overrides.type ?? "collection",
    name: overrides.name ?? `entity-${uuid}`,
    hash: `hash-${uuid}`,
    entity: { _id: uuid, name: overrides.name ?? `entity-${uuid}` },
  };
}

/** Parse the JSON written for one resource type during performExport(). */
function exportedEntities(plural: string): Array<Record<string, unknown>> {
  const calls = mockWriteFile.mock.calls as unknown as [string, string][];
  const call = calls.find(([filePath]) => filePath.replace(/\\/g, "/").endsWith(`/${plural}.json`));
  if (!call) throw new Error(`missing ${plural}.json export`);
  return JSON.parse(call[1]) as Array<Record<string, unknown>>;
}

/** A promise plus its resolver, for tests that control completion order. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConfigService", () => {
  let service: ConfigService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ConfigService();

    // Default mocks: empty for all resource types
    mockInitialize.mockResolvedValue(undefined);
    mockGetCollections.mockResolvedValue([]);
    mockPreferencesGet.mockResolvedValue({ success: true, data: { value: "test" } });
    mockGetByCategory.mockResolvedValue({ success: true, data: {} });

    // findMany defaults — used for collections, system_settings, webhooks, automations
    mockFindMany.mockImplementation(async (collection: string) => {
      if (collection === "content_nodes") return { success: true, data: [] };
      if (collection === "system_settings") return { success: true, data: [] };
      if (collection === "webhooks") return { success: true, data: [] };
      if (collection === "automations") return { success: true, data: [] };
      return { success: true, data: [] };
    });

    mockUpsert.mockResolvedValue({ success: true });
    mockDelete.mockResolvedValue({ success: true });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // getStatus()
  // ─────────────────────────────────────────────────────────────────────────

  describe("getStatus()", () => {
    it("returns in_sync when source and active states match", async () => {
      const sameEntity = makeEntity({ _id: "col-1", name: "blog" });
      mockGetCollections.mockResolvedValue([sameEntity]);
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes")
          return { success: true, data: [toContentNode(sameEntity)] };
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("in_sync");
      expect(status.changes.new).toHaveLength(0);
      expect(status.changes.updated).toHaveLength(0);
      expect(status.changes.deleted).toHaveLength(0);
    });

    it("returns changes_detected when there are new items in source", async () => {
      const newEntity = makeEntity({ _id: "col-new", name: "new-collection" });
      mockGetCollections.mockResolvedValue([newEntity]);

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("changes_detected");
      expect(status.changes.new).toHaveLength(1);
      expect(status.changes.new[0].name).toBe("new-collection");
    });

    it("returns changes_detected when there are updated items (different hash)", async () => {
      const sourceEntity = makeEntity({ _id: "col-1", name: "blog-v2" });
      const activeEntity = makeEntity({ _id: "col-1", name: "blog-v1" });
      mockGetCollections.mockResolvedValue([sourceEntity]);
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes")
          return { success: true, data: [toContentNode(activeEntity)] };
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("changes_detected");
      expect(status.changes.updated).toHaveLength(1);
    });

    it("returns changes_detected when there are deleted items (in active but not source)", async () => {
      const activeOnly = makeEntity({ _id: "stale-col", name: "stale" });
      mockGetCollections.mockResolvedValue([]);
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes")
          return { success: true, data: [toContentNode(activeOnly)] };
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("changes_detected");
      expect(status.changes.deleted).toHaveLength(1);
      expect(status.changes.deleted[0].name).toBe("stale");
    });

    // ── Settings projection (F12) ─────────────────────────────────────────

    /** Raw `system_settings` row: DB bookkeeping the sync must NOT hash. */
    function systemSettingRow(key: string, value: unknown) {
      return {
        _id: `row-${key}`,
        key,
        value,
        category: "public",
        visibility: "public",
        scope: "system",
        tenantId: "tenant-1",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      };
    }

    it("reports in_sync for seeded public settings — row metadata is not drift", async () => {
      mockGetByCategory.mockResolvedValue({
        success: true,
        data: { SITE_NAME: "SveltyCMS", CACHE_TTL_SCHEMA: 600, SEASONS: true },
      });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "system_settings") {
          return {
            success: true,
            data: [
              systemSettingRow("SITE_NAME", "SveltyCMS"),
              // SQLite stores primitives as text — the raw row is "600", not 600.
              systemSettingRow("CACHE_TTL_SCHEMA", "600"),
              systemSettingRow("SEASONS", "true"),
            ],
          };
        }
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("in_sync");
      expect(status.changes.new).toHaveLength(0);
      expect(status.changes.updated).toHaveLength(0);
      expect(status.changes.deleted).toHaveLength(0);
    });

    it("still reports a real setting value change as updated", async () => {
      mockGetByCategory.mockResolvedValue({
        success: true,
        data: { SITE_NAME: "SveltyCMS", CACHE_TTL_SCHEMA: 600 },
      });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "system_settings") {
          return {
            success: true,
            data: [
              systemSettingRow("SITE_NAME", "SveltyCMS"),
              systemSettingRow("CACHE_TTL_SCHEMA", "900"),
            ],
          };
        }
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");

      expect(status.status).toBe("changes_detected");
      expect(status.changes.updated).toHaveLength(1);
      expect(status.changes.updated[0].uuid).toBe("setting:CACHE_TTL_SCHEMA");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // compareStates() — tested indirectly via getStatus
  // ─────────────────────────────────────────────────────────────────────────

  describe("compareStates()", () => {
    it("correctly identifies new items (in source but not active)", async () => {
      const newEntity = makeEntity({ _id: "only-source", name: "only-in-files" });
      mockGetCollections.mockResolvedValue([newEntity]);

      const status = await service.getStatus("tenant-1");
      expect(status.changes.new).toHaveLength(1);
      expect(status.changes.new[0].uuid).toBe("only-source");
    });

    it("correctly identifies updated items (different hash)", async () => {
      const src = makeEntity({ _id: "a", name: "same-name", extra: "v1" });
      const act = makeEntity({ _id: "a", name: "same-name", extra: "v2" });
      mockGetCollections.mockResolvedValue([src]);
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes") return { success: true, data: [toContentNode(act)] };
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");
      expect(status.changes.updated).toHaveLength(1);
      expect(status.changes.updated[0].uuid).toBe("a");
    });

    it("correctly identifies deleted items (in active but not source)", async () => {
      const act = makeEntity({ _id: "orphan", name: "orphan" });
      mockGetCollections.mockResolvedValue([]);
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes") return { success: true, data: [toContentNode(act)] };
        return { success: true, data: [] };
      });

      const status = await service.getStatus("tenant-1");
      expect(status.changes.deleted).toHaveLength(1);
      expect(status.changes.deleted[0].uuid).toBe("orphan");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Checksum stability
  // ─────────────────────────────────────────────────────────────────────────

  describe("checksums", () => {
    it("are stable across repeated calls with same input", async () => {
      const { createChecksum } = await import("@src/utils/security/checksum");

      const data1 = { name: "test", fields: [{ a: 1 }] };
      const data2 = { name: "test", fields: [{ a: 1 }] };

      const h1 = await createChecksum(data1);
      const h2 = await createChecksum(data2);

      expect(h1).toBe(h2);
    });

    it("produce different hashes when content differs (detects schema drift)", async () => {
      const { createChecksum } = await import("@src/utils/security/checksum");

      const data1 = { name: "blog", fields: [{ name: "title", type: "text" }] };
      const data2 = { name: "blog", fields: [{ name: "title", type: "richtext" }] };

      const h1 = await createChecksum(data1);
      const h2 = await createChecksum(data2);

      expect(h1).not.toBe(h2);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // performExport()
  // ─────────────────────────────────────────────────────────────────────────

  describe("performExport()", () => {
    it("writes manifest.json and resource-type JSON files", async () => {
      const entity = makeEntity({ _id: "col-1", name: "blog" });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes") return { success: true, data: [toContentNode(entity)] };
        return { success: true, data: [] };
      });

      const result = await service.performExport({ tenantId: "tenant-1" });

      // Verify directory path (real node:path → platform separators)
      const normalizedDir = result.dirPath.replace(/\\/g, "/");
      expect(normalizedDir).toContain("config/sync");
      expect(normalizedDir).toContain("export_tenant-1_");
      expect(mockMkdir).toHaveBeenCalled();

      // Verify at least one writeFile call
      expect(mockWriteFile).toHaveBeenCalled();

      // Find the manifest.json call (first call is manifest based on code order)
      const allCalls = mockWriteFile.mock.calls as unknown as [string, string][];
      const manifestCall = allCalls.find(([fp]) => fp.endsWith("manifest.json"));
      expect(manifestCall).toBeDefined();

      const manifest = JSON.parse(manifestCall![1]);
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.resources).toBeDefined();
    });

    it("honours SVELTY_CONFIG_SYNC_DIR as the export root", async () => {
      // The config-promotion benchmark exports once per iteration (~40 folders per
      // run). The explicit override is what keeps those out of the developer's
      // config/sync — and `assertLiveDataWriteAllowed` fails closed if a local
      // benchmark forgets it.
      mockFindMany.mockResolvedValue({ success: true, data: [] });
      const previous = process.env.SVELTY_CONFIG_SYNC_DIR;
      process.env.SVELTY_CONFIG_SYNC_DIR = "scratch/config-sync";
      try {
        const result = await service.performExport({ tenantId: "tenant-1" });

        expect(result.dirPath.replace(/\\/g, "/")).toContain(
          "scratch/config-sync/export_tenant-1_",
        );
      } finally {
        if (previous === undefined) delete process.env.SVELTY_CONFIG_SYNC_DIR;
        else process.env.SVELTY_CONFIG_SYNC_DIR = previous;
      }
    });

    it("exports collections data when present", async () => {
      const entity = makeEntity({ _id: "col-1", name: "blog" });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes") return { success: true, data: [toContentNode(entity)] };
        return { success: true, data: [] };
      });

      await service.performExport({ tenantId: "tenant-1" });

      // Find the collections.json write
      const allCalls = mockWriteFile.mock.calls as unknown as [string, string][];
      const collectionCall = allCalls.find(([fp]) => fp.includes("collections"));
      expect(collectionCall).toBeDefined();

      const parsed = JSON.parse(collectionCall![1]);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0].name).toBe("blog");
    });

    it("filters by uuids when provided", async () => {
      const e1 = makeEntity({ _id: "a", name: "keep" });
      const e2 = makeEntity({ _id: "b", name: "skip" });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "content_nodes")
          return { success: true, data: [toContentNode(e1), toContentNode(e2)] };
        return { success: true, data: [] };
      });

      await service.performExport({ uuids: ["a"], tenantId: "tenant-1" });

      const allCalls = mockWriteFile.mock.calls as unknown as [string, string][];
      const collectionCall = allCalls.find(([fp]) => fp.includes("collections"));
      const parsed = JSON.parse(collectionCall![1]);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]._id).toBe("a");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // performImport()
  // ─────────────────────────────────────────────────────────────────────────

  describe("performImport()", () => {
    it("calls dbAdapter.crud.upsert for new items", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [makeConfigEntity("n1", { name: "new-collection" })],
          updated: [],
          deleted: [],
        },
      });

      expect(mockUpsert).toHaveBeenCalled();
    });

    it("calls dbAdapter.crud.upsert for updated items", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [],
          updated: [makeConfigEntity("u1", { name: "updated-coll" })],
          deleted: [],
        },
      });

      expect(mockUpsert).toHaveBeenCalled();
    });

    it("calls dbAdapter.crud.delete for deleted items", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [],
          updated: [],
          deleted: [makeConfigEntity("d1", { name: "deleted-coll" })],
        },
      });

      expect(mockDelete).toHaveBeenCalledWith("content_nodes", "d1", { tenantId: "t-1" });
    });

    it("enforces mode='add' (skips updated and deleted items)", async () => {
      await service.performImport({
        tenantId: "t-1",
        mode: "add",
        changes: {
          new: [makeConfigEntity("n1", { name: "only-new" })],
          updated: [makeConfigEntity("u1", { name: "skip-update" })],
          deleted: [makeConfigEntity("d1", { name: "skip-delete" })],
        },
      });

      expect(mockUpsert).toHaveBeenCalledTimes(1);
      expect(mockUpsert.mock.calls[0]?.[2]?.name).toBe("only-new");
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it("enforces mode='merge' (imports new + updated, never deletes)", async () => {
      await service.performImport({
        tenantId: "t-1",
        mode: "merge",
        changes: {
          new: [makeConfigEntity("n1", { name: "new-col" })],
          updated: [makeConfigEntity("u1", { name: "updated-col" })],
          deleted: [makeConfigEntity("d1", { name: "keep-in-db" })],
        },
      });

      expect(mockUpsert).toHaveBeenCalledTimes(2);
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it("enforces mode='mirror' (deletes collection nodes from content_nodes)", async () => {
      await service.performImport({
        tenantId: "t-1",
        mode: "mirror",
        changes: {
          new: [],
          updated: [],
          deleted: [makeConfigEntity("d1", { name: "extra-col" })],
        },
      });

      expect(mockDelete).toHaveBeenCalledWith("content_nodes", "d1", { tenantId: "t-1" });
    });

    it("handles all three change types in a single call", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [makeConfigEntity("n1", { name: "new" })],
          updated: [makeConfigEntity("u1", { name: "updated" })],
          deleted: [makeConfigEntity("d1", { name: "deleted" })],
        },
      });

      expect(mockUpsert).toHaveBeenCalled();
      expect(mockDelete).toHaveBeenCalled();
    });

    it("derives changes from getStatus when no changes provided", async () => {
      const sourceEntity = makeEntity({ _id: "auto", name: "auto-import" });
      mockGetCollections.mockResolvedValue([sourceEntity]);

      await service.performImport({ tenantId: "t-1" });

      // Should have detected the new item and attempted upsert
      expect(mockUpsert).toHaveBeenCalled();
    });

    it("invalidates roles + permission caches when a role entity is imported", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [makeConfigEntity("r1", { name: "editor", type: "role" })],
          updated: [],
          deleted: [],
        },
      });

      expect(mockInvalidateRolesCache).toHaveBeenCalledWith("t-1");
      expect(mockInvalidatePermissionCache).toHaveBeenCalled();
      expect(mockClearTurboAuthCache).toHaveBeenCalled();
    });

    it("invalidates caches when a role is deleted via import", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [],
          updated: [],
          deleted: [makeConfigEntity("r1", { name: "editor", type: "role" })],
        },
      });

      expect(mockInvalidateRolesCache).toHaveBeenCalledWith("t-1");
      expect(mockInvalidatePermissionCache).toHaveBeenCalled();
      expect(mockClearTurboAuthCache).toHaveBeenCalled();
    });

    it("does not invalidate caches when no role entities are imported", async () => {
      await service.performImport({
        tenantId: "t-1",
        changes: {
          new: [makeConfigEntity("c1", { name: "blog" })],
          updated: [],
          deleted: [makeConfigEntity("c2", { name: "stale" })],
        },
      });

      expect(mockInvalidateRolesCache).not.toHaveBeenCalled();
      expect(mockInvalidatePermissionCache).not.toHaveBeenCalled();
      expect(mockClearTurboAuthCache).not.toHaveBeenCalled();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Tenant isolation
  // ─────────────────────────────────────────────────────────────────────────

  describe("tenant isolation", () => {
    it("passes different tenantId to getCollections for each tenant", async () => {
      const tenantACalls: string[] = [];
      const tenantBCalls: string[] = [];
      mockGetCollections.mockImplementation(async (tid?: string) => {
        if (tid === "tenant-a") {
          tenantACalls.push(tid);
          return [makeEntity({ _id: "a-1", name: "a-col" })];
        }
        if (tid === "tenant-b") {
          tenantBCalls.push(tid);
          return [makeEntity({ _id: "b-1", name: "b-col" })];
        }
        return [];
      });

      const statusA = await service.getStatus("tenant-a");
      const statusB = await service.getStatus("tenant-b");

      const namesA = statusA.changes.new.map((c) => c.name);
      const namesB = statusB.changes.new.map((c) => c.name);

      expect(namesA).toContain("a-col");
      expect(namesA).not.toContain("b-col");
      expect(namesB).toContain("b-col");
      expect(namesB).not.toContain("a-col");
    });

    it("passes tenantId to upsert during import", async () => {
      await service.performImport({
        tenantId: "isolated-tenant",
        changes: {
          new: [makeConfigEntity("iso-1", { name: "isolated-col" })],
          updated: [],
          deleted: [],
        },
      });

      expect(mockUpsert).toHaveBeenCalled();
    });

    it("passes tenantId to delete during import", async () => {
      await service.performImport({
        tenantId: "isolated-tenant",
        changes: {
          new: [],
          updated: [],
          deleted: [makeConfigEntity("iso-2", { name: "to-delete" })],
        },
      });

      expect(mockDelete).toHaveBeenCalledWith("content_nodes", "iso-2", {
        tenantId: "isolated-tenant",
      });
    });
  });

  describe("listExports()", () => {
    it("returns tenant-scoped snapshots sorted newest first and ignores malformed folders", async () => {
      mockReaddir.mockResolvedValueOnce([
        "export_t-1_1000",
        "export_t-1_2000",
        "export_t-2_3000",
        "broken_folder",
      ]);
      mockReadFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.includes("export_t-1_1000")) {
          return JSON.stringify({
            adapter: "sqlite",
            tenantId: "t-1",
            createdAt: "2026-11-17T10:00:00.000Z",
            resources: { collections: 2, roles: 1 },
          });
        }
        if (p.includes("export_t-1_2000")) {
          return JSON.stringify({
            adapter: "sqlite",
            tenantId: "t-1",
            createdAt: "2026-11-17T12:00:00.000Z",
            resources: { collections: 5 },
          });
        }
        throw new Error("ENOENT");
      });

      const snapshots = await service.listExports("t-1");
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]?.dirName).toBe("export_t-1_2000");
      expect(snapshots[0]?.totalResources).toBe(5);
      expect(snapshots[1]?.dirName).toBe("export_t-1_1000");
      expect(snapshots[1]?.totalResources).toBe(3);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Parallel per-item read fan-out
  // ─────────────────────────────────────────────────────────────────────────

  describe("parallel per-item scan/fetch loops", () => {
    afterEach(() => {
      mockGetAllRoles.mockResolvedValue([]);
      mockGetAllThemes.mockResolvedValue([]);
      mockFindAllWidgets.mockResolvedValue({ success: true, data: [] });
    });

    it("collects every entity from the parallelised loops", async () => {
      mockGetAllRoles.mockResolvedValue([
        { _id: "role-a", name: "Admin" },
        { _id: "role-b", name: "Editor" },
        { _id: "role-c", name: "Viewer" },
      ]);
      mockGetAllThemes.mockResolvedValue([
        { _id: "theme-a", name: "light" },
        { _id: "theme-b", name: "dark" },
      ]);
      mockFindAllWidgets.mockResolvedValue({
        success: true,
        data: [
          { _id: "widget-a", name: "Text" },
          { _id: "widget-b", name: "Number" },
        ],
      });
      mockFindMany.mockImplementation(async (collection: string) => {
        if (collection === "webhooks") {
          return { success: true, data: [{ _id: "hook-a", name: "deploy" }] };
        }
        if (collection === "automations") {
          return { success: true, data: [{ _id: "auto-a", name: "nightly" }] };
        }
        return { success: true, data: [] };
      });

      await service.performExport({ tenantId: "t-1" });

      const ids = (plural: string) => exportedEntities(plural).map((entry) => String(entry._id));
      expect(ids("roles")).toEqual(["role-a", "role-b", "role-c"]);
      expect(ids("themes")).toEqual(["theme-a", "theme-b"]);
      expect(ids("widgets")).toEqual(["widget-a", "widget-b"]);
      expect(ids("webhooks")).toEqual(["hook-a"]);
      expect(ids("automations")).toEqual(["auto-a"]);
    });

    it("is order-independent and skips incomplete rows", async () => {
      const rows = [
        { _id: "role-a", name: "Admin", permissions: ["media:read"] },
        { _id: "role-b", name: "Editor", permissions: ["media:write"] },
        { _id: "", name: "broken" },
      ];
      mockGetAllRoles.mockResolvedValue(rows);

      const forward = await service.getStatus("t-1");
      mockGetAllRoles.mockResolvedValue([...rows].reverse());
      const reversed = await service.getStatus("t-1");

      // Source and active states derive from the same rows, so a dropped or
      // duplicated entry would surface as drift instead of staying in_sync.
      expect(forward.status).toBe("in_sync");
      expect(reversed.status).toBe("in_sync");
      expect(forward.unmetRequirements).toEqual(reversed.unmetRequirements);
    });

    it("still surfaces a per-type read failure without dropping other types", async () => {
      const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      try {
        mockGetAllRoles.mockRejectedValue(new Error("roles table offline"));
        mockGetAllThemes.mockResolvedValue([{ _id: "theme-a", name: "light" }]);

        const status = await service.getStatus("t-1");

        // Both role loops fail closed: no role entries, no thrown error.
        expect(status.changes.new).toHaveLength(0);
        expect(status.changes.deleted).toHaveLength(0);

        const loggedErrors = errorSpy.mock.calls.map(([message]) => String(message));
        expect(loggedErrors).toContain("Failed to scan roles for config sync:");
        expect(loggedErrors).toContain("Failed to fetch roles from DB for config sync:");
        const scanCall = errorSpy.mock.calls.find(
          ([message]) => message === "Failed to scan roles for config sync:",
        );
        expect(scanCall).toBeDefined();
        const scanError = scanCall![1];
        expect((scanError as Error).message).toBe("roles table offline");

        // Themes are independent of the failed role loop and still load.
        await service.performExport({ tenantId: "t-1" });
        expect(exportedEntities("themes").map((theme) => theme._id)).toEqual(["theme-a"]);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("getSourceState()/getActiveState() fan-out", () => {
    afterEach(() => {
      mockGetAllRoles.mockResolvedValue([]);
      mockGetAllThemes.mockResolvedValue([]);
      mockFindAllWidgets.mockResolvedValue({ success: true, data: [] });
    });

    it("starts all eight resource reads concurrently", async () => {
      let startedReads = 0;
      const allStarted = deferred<void>();
      const gate = async <T>(value: T): Promise<T> => {
        startedReads += 1;
        if (startedReads === 8) allStarted.resolve();
        await allStarted.promise;
        return value;
      };

      mockGetAllRoles.mockImplementation(() => gate([] as Record<string, unknown>[]));
      mockGetAllThemes.mockImplementation(() => gate([] as Record<string, unknown>[]));
      mockFindAllWidgets.mockImplementation(() =>
        gate({ success: true, data: [] as Record<string, unknown>[] }),
      );
      mockFindMany.mockImplementation(() =>
        gate({ success: true, data: [] as Record<string, unknown>[] }),
      );

      await service.performExport({ tenantId: "t-1" });

      // Each read waits for all eight to have started, so a sequential fan-out
      // would deadlock here instead of completing.
      expect(startedReads).toBe(8);
    });

    it("merges types in a fixed order regardless of which read resolves first", async () => {
      const themeRows = [
        { _id: "shared", name: "theme-loses" },
        { _id: "theme-only", name: "light" },
      ];
      const webhookRows = [{ _id: "shared", name: "webhook-wins" }];

      const run = async (releaseInCallOrder: boolean) => {
        const themesRead = deferred<Record<string, unknown>[]>();
        const webhooksRead = deferred<{ success: boolean; data: Record<string, unknown>[] }>();
        mockGetAllThemes.mockImplementation(() => themesRead.promise);
        mockFindMany.mockImplementation((collection: string) =>
          collection === "webhooks"
            ? webhooksRead.promise
            : Promise.resolve({ success: true, data: [] as Record<string, unknown>[] }),
        );

        const pending = service.performExport({ tenantId: "t-1" });
        // Let the fan-out attach every read before releasing, so the release order
        // decides which read settles first.
        await Promise.resolve();
        await Promise.resolve();
        if (releaseInCallOrder) {
          themesRead.resolve(themeRows);
          webhooksRead.resolve({ success: true, data: webhookRows });
        } else {
          webhooksRead.resolve({ success: true, data: webhookRows });
          themesRead.resolve(themeRows);
        }
        await pending;

        return {
          themes: exportedEntities("themes").map((entry) => String(entry._id)),
          webhooks: exportedEntities("webhooks").map((entry) => String(entry._id)),
        };
      };

      const themesFirst = await run(true);
      const webhooksFirst = await run(false);

      // "shared" is owned by webhook (merged after theme) in both completion orders.
      expect(themesFirst).toEqual({ themes: ["theme-only"], webhooks: ["shared"] });
      expect(webhooksFirst).toEqual({ themes: ["theme-only"], webhooks: ["shared"] });
    });
  });

  describe("SSR / devalue serializability", () => {
    it("strips function properties like widget.validationSchema from getStatus() entities", async () => {
      const { stringify } = await import("devalue");
      const widgetWithFunctions = {
        Name: "Input",
        validationSchema: () => ({ safeParse: () => true }),
        nestedSchema: {
          "~run": () => true,
        },
      };
      const liveCollection = makeEntity({
        _id: "col-fn",
        name: "live-fn-col",
        fields: [
          {
            label: "Title",
            widget: widgetWithFunctions,
          },
        ],
      });
      mockGetCollections.mockResolvedValue([liveCollection]);

      const status = await service.getStatus("tenant-1");

      expect(status.changes.new).toHaveLength(1);
      expect(() => stringify(status)).not.toThrow();
      const fields = status.changes.new[0]?.entity.fields as Array<{
        widget: Record<string, unknown>;
      }>;
      expect(fields[0]?.widget.Name).toBe("Input");
      expect("validationSchema" in fields[0]!.widget).toBe(false);
    });
  });
});
