/**
 * @file tests/bun/databases/db-interface.test.ts
 * @description Database-agnostic interface tests
 *
 * These tests verify that database adapters conform to the IDBAdapter interface
 * and handle operations correctly regardless of the underlying database technology.
 *
 * NOTE: TypeScript errors for 'bun:test' module are expected - it's a runtime module.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// 🟢 Apply the v8 shim before any MongoDB/Bson imports
// This must happen before the dynamic import of MongoDBAdapter below.
import "../../../src/utils/v8-shim";

// 🚀  Aggressively mock SvelteKit and Store environment for standalone adapter tests
vi.mock("$app/environment", () => ({
  browser: false,
  dev: false,
  building: false,
  version: "1.0.0",
}));
vi.mock("@src/stores/screen-size-store.svelte", () => ({
  screenSize: { isMobile: false, isTablet: false, isDesktop: true },
}));
vi.mock("@src/stores/toast.svelte", () => ({ toast: { show: () => {} } }));
vi.mock("@src/stores/widget-store.svelte", () => ({
  widgets: { initialize: () => {} },
}));
vi.mock("svelte", () => ({
  mount: () => ({}),
  unmount: () => ({}),
}));
// Mock Svelte 5 Runes. `$state` must keep its `.raw` / `.snapshot` members:
// `db.connect()` initializes the system-state store, which calls `$state.raw`.
const rune = (v: any) => v;
(globalThis as any).$state = Object.assign(rune, { raw: rune, snapshot: rune });
(globalThis as any).$derived = Object.assign(rune, { by: rune });
(globalThis as any).$effect = Object.assign(() => {}, { pre: () => {}, tracking: () => false });

import type { DatabaseId, IDBAdapter } from "../../../src/databases/db-interface";
import { requireWireMethods, unwrapResult } from "./wire-contract";

function normalizeStoredValue(value: any) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }

  return value;
}

describe("Database Interface Contract Tests", () => {
  let db: IDBAdapter | null = null;
  let currentDbType = process.env.DB_TYPE || "sqlite";
  let sqliteTestDbPath: string | null = null;

  beforeAll(async () => {
    // @ts-ignore - private.test.ts is generated at runtime in CI, not present at type-check time
    const imported = await import("../../../config/private.test").catch(() => ({
      privateEnv: {} as any,
      privateConfig: {} as any,
      database: {} as any,
      default: {} as any,
    }));

    const privateConfig =
      (imported as any).privateEnv ||
      (imported as any).privateConfig ||
      (imported as any).default ||
      {};

    const databaseConfig =
      (imported as any).database || privateConfig.database || privateConfig.db || {};

    currentDbType =
      process.env.DB_TYPE ||
      privateConfig.DB_TYPE ||
      databaseConfig.type ||
      privateConfig.database?.type ||
      "sqlite";

    console.log(`DB Interface Test: Testing adapter for ${currentDbType}...`);

    if (currentDbType === "mongodb") {
      const { MongoDBAdapter } = await import("../../../src/databases/mongodb/mongo-db-adapter");
      db = new MongoDBAdapter();
    } else if (currentDbType === "mariadb") {
      const { MariaDBAdapter } = await import("../../../src/databases/mariadb/mariadb-adapter");
      db = new MariaDBAdapter() as any;
    } else if (currentDbType === "postgresql") {
      const { PostgreSQLAdapter } =
        await import("../../../src/databases/postgresql/postgres-adapter");
      db = new PostgreSQLAdapter() as any;
    } else {
      const { SQLiteAdapter } = await import("../../../src/databases/sqlite/sqlite-adapter");
      db = new SQLiteAdapter() as any;
    }

    try {
      if (!db) throw new Error("Database adapter not initialized");

      console.log("DB Interface Test: Connecting...");

      const host =
        process.env.DB_HOST ||
        privateConfig.DB_HOST ||
        databaseConfig.host ||
        privateConfig.database?.host ||
        "127.0.0.1";

      const dbName =
        process.env.DB_NAME ||
        privateConfig.DB_NAME ||
        databaseConfig.name ||
        privateConfig.database?.name ||
        "sveltycms_test";

      const user =
        process.env.DB_USER ||
        privateConfig.DB_USER ||
        databaseConfig.user ||
        privateConfig.database?.user ||
        "";

      const pass =
        process.env.DB_PASSWORD ||
        privateConfig.DB_PASSWORD ||
        databaseConfig.password ||
        privateConfig.database?.password ||
        "";

      if (currentDbType === "mongodb") {
        const port =
          process.env.DB_PORT ||
          privateConfig.DB_PORT ||
          databaseConfig.port ||
          privateConfig.database?.port ||
          "27017";

        // Defensive guard in case port is set to another DB's default
        const finalPort =
          port === 3306 || port === "3306" || port === 5432 || port === "5432" ? "27017" : port;

        const buildUri = (authSrc?: string) => {
          if (user && pass) {
            const source = encodeURIComponent(authSrc || dbName);
            return `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(
              pass,
            )}@${host}:${finalPort}/${dbName}?authSource=${source}`;
          }
          return `mongodb://${host}:${finalPort}/${dbName}`;
        };

        const primaryUri = buildUri(
          process.env.DB_AUTH_SOURCE ||
            privateConfig.DB_AUTH_SOURCE ||
            databaseConfig.authSource ||
            dbName,
        );

        let result = await (db as any).connect(primaryUri, {
          serverSelectionTimeoutMS: 8000,
          connectTimeoutMS: 8000,
        });

        if (!result?.success && user && pass) {
          console.warn(
            "DB Interface Test: MongoDB primary auth failed. Trying admin authSource fallback...",
          );
          await db.disconnect().catch(() => {});
          const adminUri = buildUri("admin");
          result = await (db as any).connect(adminUri, {
            serverSelectionTimeoutMS: 8000,
            connectTimeoutMS: 8000,
          });
        }

        if (!result?.success && !user && !pass) {
          console.warn("DB Interface Test: MongoDB unauthenticated connection fallback...");
          await db.disconnect().catch(() => {});
          const noAuthUri = buildUri(undefined)
            .replace(/\/\/[^:@/]+:[^@/]+@/, "//")
            .replace(/\?authSource=.*/, "");
          result = await (db as any).connect(noAuthUri, {
            serverSelectionTimeoutMS: 8000,
            connectTimeoutMS: 8000,
          });
        }

        if (!result?.success) {
          throw new Error(`Failed to connect to MongoDB: ${result?.message || "unknown error"}`);
        }
      } else if (currentDbType === "mariadb") {
        const port =
          process.env.DB_PORT ||
          privateConfig.DB_PORT ||
          databaseConfig.port ||
          privateConfig.database?.port ||
          "3306";

        let connectionString = `mariadb://${host}:${port}/${dbName}`;

        if (user && pass) {
          connectionString = `mariadb://${encodeURIComponent(user)}:${encodeURIComponent(
            pass,
          )}@${host}:${port}/${dbName}`;
        }

        await db.connect(connectionString);
      } else if (currentDbType === "postgresql") {
        const port =
          process.env.DB_PORT ||
          privateConfig.DB_PORT ||
          databaseConfig.port ||
          privateConfig.database?.port ||
          "5432";

        let connectionString = `postgres://${host}:${port}/${dbName}`;

        if (user && pass) {
          connectionString = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(
            pass,
          )}@${host}:${port}/${dbName}`;
        }

        console.log("Postgres connecting to " + connectionString.replace(/:.+@/, ":****@"));
        await db.connect(connectionString);
        console.log("Postgres connected.");
      } else {
        // Dedicated sqlite file: this contract test connects its own adapter and
        // unlinks the file in afterAll. Deriving the path from DB_NAME pointed it at
        // the shared harness database, where that unlink removed the file the preview
        // server still had open: the server kept reading the deleted inode while the
        // test process wrote a fresh file at the same path, so they diverged.
        const { mkdirSync, rmSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        const finalPath = "config/test-database/sveltycms_test_interface.sqlite";
        mkdirSync(dirname(finalPath), { recursive: true });
        for (const p of [finalPath, `${finalPath}-wal`, `${finalPath}-shm`]) {
          rmSync(p, { force: true });
        }
        sqliteTestDbPath = finalPath;
        await db.connect(finalPath);
      }

      console.log("DB Interface Test: Initializing features...");

      await Promise.all([
        db.ensureAuth?.().then(() => console.log("ensureAuth done")),
        db.ensureMedia?.().then(() => console.log("ensureMedia done")),
        db.ensureContent?.().then(() => console.log("ensureContent done")),
        db.ensureSystem?.().then(() => console.log("ensureSystem done")),
        db.ensureMonitoring?.().then(() => console.log("ensureMonitoring done")),
      ]);

      console.log("DB Interface Test: All features initialized (if available)");
    } catch (err) {
      console.error("DB Interface Test Check: Failed to initialize features", err);
    }
  }, 60000);

  afterAll(async () => {
    try {
      if (db?.isConnected?.()) {
        await db.disconnect();
      }
    } catch (error) {
      console.warn("DB Interface Test: non-fatal disconnect error", error);
    }

    if (sqliteTestDbPath) {
      // Only ever the dedicated file above — never the shared harness database.
      const { existsSync, unlinkSync } = await import("node:fs");
      const { resolve } = await import("node:path");
      const fullPath = resolve(process.cwd(), sqliteTestDbPath);
      for (const p of [fullPath, `${fullPath}-wal`, `${fullPath}-shm`]) {
        try {
          if (existsSync(p)) unlinkSync(p);
        } catch {
          /* safe */
        }
      }
    }
  });

  describe("Connection Management", () => {
    it("should implement connect method", () => {
      expect(typeof db?.connect).toBe("function");
    });

    it("should implement disconnect method", () => {
      expect(typeof db?.disconnect).toBe("function");
    });

    it("should implement isConnected method", () => {
      expect(typeof db?.isConnected).toBe("function");
    });

    it("should implement getConnectionHealth method", () => {
      expect(typeof db?.getConnectionHealth).toBe("function");
    });

    it("should implement waitForConnection method", () => {
      if (db?.waitForConnection) {
        expect(typeof db.waitForConnection).toBe("function");
      }
    });
  });

  describe("CRUD Operations", () => {
    it("should implement findOne method", () => {
      expect(typeof db?.crud?.findOne).toBe("function");
    });

    it("should implement findMany method", () => {
      expect(typeof db?.crud?.findMany).toBe("function");
    });

    it("should implement insert method", () => {
      expect(typeof db?.crud?.insert).toBe("function");
    });

    it("should implement update method", () => {
      expect(typeof db?.crud?.update).toBe("function");
    });

    it("should implement delete method", () => {
      expect(typeof db?.crud?.delete).toBe("function");
    });

    it("should implement batch operations", () => {
      expect(typeof db?.crud?.findByIds).toBe("function");
      expect(typeof db?.crud?.insertMany).toBe("function");
      expect(typeof db?.crud?.updateMany).toBe("function");
      expect(typeof db?.crud?.deleteMany).toBe("function");
    });

    it("should implement upsert operations", () => {
      expect(typeof db?.crud?.upsert).toBe("function");
      expect(typeof db?.crud?.upsertMany).toBe("function");
    });

    it("should implement aggregation methods", () => {
      expect(typeof db?.crud?.count).toBe("function");
      expect(typeof db?.crud?.exists).toBe("function");
      expect(typeof db?.crud?.aggregate).toBe("function");
    });
  });

  describe("Authentication Interface", () => {
    it("should implement user management methods", () => {
      expect(typeof db?.auth?.createUser).toBe("function");
      expect(typeof db?.auth?.getUserById).toBe("function");
      expect(typeof db?.auth?.getUserByEmail).toBe("function");
      expect(typeof db?.auth?.updateUserAttributes).toBe("function");
      expect(typeof db?.auth?.deleteUser).toBe("function");
      expect(typeof db?.auth?.getAllUsers).toBe("function");
    });

    it("should implement session management methods", () => {
      expect(typeof db?.auth?.createSession).toBe("function");
      expect(typeof db?.auth?.validateSession).toBe("function");
      expect(typeof db?.auth?.deleteSession).toBe("function");
      expect(typeof db?.auth?.deleteExpiredSessions).toBe("function");
      expect(typeof db?.auth?.invalidateAllUserSessions).toBe("function");
    });

    it("should implement token management methods", () => {
      expect(typeof db?.auth?.createToken).toBe("function");
      expect(typeof db?.auth?.validateToken).toBe("function");
      expect(typeof db?.auth?.consumeToken).toBe("function");
      expect(typeof db?.auth?.deleteExpiredTokens).toBe("function");
    });
  });

  describe("DatabaseResult Contract", () => {
    it("live adapter calls return a well-formed DatabaseResult envelope", async () => {
      if (!db) throw new Error("Database not initialized");

      // Previously these were literals asserted against themselves — true by
      // construction. Assert the real envelope shape instead.
      const ok = await db.getVersion();
      expect(typeof ok.success).toBe("boolean");
      if (ok.success) {
        expect(ok.data).toBeDefined();
      } else {
        expect(ok.error?.code ?? ok.message).toBeTruthy();
      }

      // A miss is still a success envelope with null data (never a thrown error).
      const miss = await db.crud.findOne("system_preferences", {
        _id: "__definitely_missing__" as DatabaseId,
      });
      expect(miss.success).toBe(true);
      if (miss.success) {
        expect(miss.data ?? null).toBeNull();
      }
    });
  });

  describe("Batch Operations Interface", () => {
    it("should implement batch execution method", () => {
      expect(typeof db?.batch?.execute).toBe("function");
    });

    it("should implement bulkInsert method", () => {
      expect(typeof db?.batch?.bulkInsert).toBe("function");
    });

    it("should implement bulkUpdate method", () => {
      expect(typeof db?.batch?.bulkUpdate).toBe("function");
    });

    it("should implement bulkDelete method", () => {
      expect(typeof db?.batch?.bulkDelete).toBe("function");
    });

    it("should implement bulkUpsert method", () => {
      expect(typeof db?.batch?.bulkUpsert).toBe("function");
    });
  });

  describe("Query Builder Interface", () => {
    it("should implement queryBuilder method", () => {
      expect(typeof db?.queryBuilder).toBe("function");
    });

    it("should return QueryBuilder with required methods", async () => {
      if (db?.queryBuilder) {
        await db.ensureCollections?.();

        const builder = db.queryBuilder("test_collection");

        expect(typeof builder.where).toBe("function");
        expect(typeof builder.whereIn).toBe("function");
        expect(typeof builder.whereNotIn).toBe("function");

        expect(typeof builder.limit).toBe("function");
        expect(typeof builder.skip).toBe("function");
        expect(typeof builder.paginate).toBe("function");

        expect(typeof builder.sort).toBe("function");
        expect(typeof builder.orderBy).toBe("function");
        expect(typeof builder.orWhere).toBe("function");

        expect(typeof builder.select).toBe("function");
        expect(typeof builder.exclude).toBe("function");

        expect(typeof builder.count).toBe("function");
        expect(typeof builder.exists).toBe("function");
        expect(typeof builder.execute).toBe("function");
        expect(typeof builder.findOne).toBe("function");
      }
    });
  });

  describe("Content Management Interface", () => {
    it("should implement content node operations", () => {
      expect(typeof db?.content?.nodes?.getStructure).toBe("function");
      expect(typeof db?.content?.nodes?.create).toBe("function");
      expect(typeof db?.content?.nodes?.createMany).toBe("function");
      expect(typeof db?.content?.nodes?.update).toBe("function");
      expect(typeof db?.content?.nodes?.delete).toBe("function");
    });

    it("should implement draft operations", () => {
      expect(typeof db?.content?.drafts?.create).toBe("function");
      expect(typeof db?.content?.drafts?.update).toBe("function");
      expect(typeof db?.content?.drafts?.publish).toBe("function");
      expect(typeof db?.content?.drafts?.getForContent).toBe("function");
      expect(typeof db?.content?.drafts?.delete).toBe("function");
    });

    it("should implement revision operations", () => {
      expect(typeof db?.content?.revisions?.create).toBe("function");
      expect(typeof db?.content?.revisions?.getHistory).toBe("function");
      expect(typeof db?.content?.revisions?.restore).toBe("function");
      expect(typeof db?.content?.revisions?.cleanup).toBe("function");
    });
  });

  describe("Media Management Interface", () => {
    it("should implement file operations", () => {
      expect(typeof db?.media?.files?.upload).toBe("function");
      expect(typeof db?.media?.files?.uploadMany).toBe("function");
      expect(typeof db?.media?.files?.delete).toBe("function");
      expect(typeof db?.media?.files?.deleteMany).toBe("function");
      expect(typeof db?.media?.files?.search).toBe("function");
    });

    it("should implement folder operations", () => {
      expect(typeof db?.media?.folders?.create).toBe("function");
      expect(typeof db?.media?.folders?.delete).toBe("function");
      expect(typeof db?.media?.folders?.getTree).toBe("function");
      expect(typeof db?.media?.folders?.move).toBe("function");
    });
  });

  describe("Theme Management Interface", () => {
    it("should implement theme operations", () => {
      expect(typeof db?.system?.themes?.getActive).toBe("function");
      expect(typeof db?.system?.themes?.setDefault).toBe("function");
      expect(typeof db?.system?.themes?.install).toBe("function");
      expect(typeof db?.system?.themes?.uninstall).toBe("function");
      expect(typeof db?.system?.themes?.update).toBe("function");
      expect(typeof db?.system?.themes?.getAllThemes).toBe("function");
      expect(typeof db?.system?.themes?.storeThemes).toBe("function");
      expect(typeof db?.system?.themes?.ensure).toBe("function");
    });
  });

  describe("Virtual Folder Interface", () => {
    it("should implement virtual folder operations", () => {
      expect(typeof db?.system?.virtualFolder?.create).toBe("function");
      expect(typeof db?.system?.virtualFolder?.getById).toBe("function");
      expect(typeof db?.system?.virtualFolder?.getByParentId).toBe("function");
      expect(typeof db?.system?.virtualFolder?.getAll).toBe("function");
      expect(typeof db?.system?.virtualFolder?.update).toBe("function");
      expect(typeof db?.system?.virtualFolder?.addToFolder).toBe("function");
      expect(typeof db?.system?.virtualFolder?.getContents).toBe("function");
      expect(typeof db?.system?.virtualFolder?.ensure).toBe("function");
      expect(typeof db?.system?.virtualFolder?.delete).toBe("function");
      expect(typeof db?.system?.virtualFolder?.exists).toBe("function");
    });
  });

  describe("Widget Management Interface", () => {
    it("should implement widget operations", () => {
      expect(typeof db?.system?.widgets?.register).toBe("function");
      expect(typeof db?.system?.widgets?.findAll).toBe("function");
      expect(typeof db?.system?.widgets?.getActiveWidgets).toBe("function");
      expect(typeof db?.system?.widgets?.activate).toBe("function");
      expect(typeof db?.system?.widgets?.deactivate).toBe("function");
      expect(typeof db?.system?.widgets?.update).toBe("function");
    });
  });

  describe("System Preferences Interface", () => {
    it("should implement preference operations", () => {
      expect(typeof db?.system?.preferences?.get).toBe("function");
      expect(typeof db?.system?.preferences?.getMany).toBe("function");
      expect(typeof db?.system?.preferences?.set).toBe("function");
      expect(typeof db?.system?.preferences?.setMany).toBe("function");
      expect(typeof db?.system?.preferences?.delete).toBe("function");
      expect(typeof db?.system?.preferences?.clear).toBe("function");
    });
  });

  describe("Utility Methods Interface", () => {
    it("should implement utility methods", () => {
      expect(typeof db?.utils?.generateId).toBe("function");
      expect(typeof db?.utils?.validateId).toBe("function");
      expect(typeof db?.utils?.normalizePath).toBe("function");
    });

    it("should generate non-empty unique IDs", () => {
      if (!db?.utils?.generateId) return;

      const id = db.utils.generateId();
      const secondId = db.utils.generateId();

      expect(id).toBeDefined();
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
      expect(id).not.toBe(secondId);

      if (db.utils.validateId) {
        const validationResult = db.utils.validateId(id);
        expect(typeof validationResult).toBe("boolean");
      }
    });
  });

  describe("Functional Core Operations", () => {
    const TEST_TENANT = "test_tenant_alpha" as any;
    const testUserEmail = `test-${Date.now()}@contract.com`;
    let testUserId: DatabaseId;

    it("should handle full Auth user lifecycle", async () => {
      if (!db?.auth) return;

      const createRes = await db.auth.createUser({
        email: testUserEmail,
        username: "contract_user",
        password: "Password123!",
        isAdmin: false,
        role: "user",
        tenantId: TEST_TENANT,
      });

      expect(createRes.success).toBe(true);
      if (!createRes.success) throw new Error("Create user failed");

      expect(createRes.data.email).toBe(testUserEmail);
      testUserId = createRes.data._id;

      const fetchRes = await db.auth.getUserById(testUserId, {
        tenantId: TEST_TENANT,
      });
      expect(fetchRes.success).toBe(true);
      if (!fetchRes.success) throw new Error("Fetch user failed");

      expect(fetchRes.data?._id).toBe(testUserId);
      expect(fetchRes.data?.email).toBe(testUserEmail);

      const updateRes = await db.auth.updateUserAttributes(
        testUserId,
        {
          firstName: "Contract",
          lastName: "Verified",
        },
        { tenantId: TEST_TENANT },
      );

      expect(updateRes.success).toBe(true);
      if (!updateRes.success) throw new Error("Update user failed");

      const updatedUserRes = await db.auth.getUserById(testUserId, {
        tenantId: TEST_TENANT,
      });

      expect(updatedUserRes.success).toBe(true);
      if (!updatedUserRes.success) throw new Error("Fetch updated user failed");

      expect(updatedUserRes.data?.firstName).toBe("Contract");

      const emailRes = await db.auth.getUserByEmail({
        email: testUserEmail,
        tenantId: TEST_TENANT,
      });

      expect(emailRes.success).toBe(true);
      if (!emailRes.success) throw new Error("Fetch by email failed");

      expect(emailRes.data?.firstName).toBe("Contract");

      const deleteRes = await db.auth.deleteUser(testUserId, {
        tenantId: TEST_TENANT,
      });
      expect(deleteRes.success).toBe(true);

      const verifyRes = await db.auth.getUserById(testUserId, {
        tenantId: TEST_TENANT,
      });
      expect(verifyRes.success).toBe(true);
      if (!verifyRes.success) throw new Error("Verify deletion failed");

      expect(verifyRes.data).toBeNull();
    });

    it("should handle standardized CRUD round-trips using system_preferences", async () => {
      if (!db?.crud) return;

      const collection = "system_preferences";
      const testId = `pref-${Date.now()}` as any;
      const testDoc = {
        _id: testId as DatabaseId,
        key: "test_interface_key",
        value: { data: "test_value_data" },
        scope: "system",
        visibility: "private",
        tenantId: TEST_TENANT,
      };

      const insertRes = await db.crud.insert(collection, testDoc as any, {
        tenantId: TEST_TENANT,
      });

      expect(insertRes.success).toBe(true);
      if (!insertRes.success) throw new Error("Insert failed: " + insertRes.message);

      const docId = insertRes.data._id;
      expect(docId).toBeDefined();

      const findRes = await db.crud.findOne(collection, {
        _id: docId,
        tenantId: TEST_TENANT,
      } as any);

      expect(findRes.success).toBe(true);
      if (!findRes.success || !findRes.data) throw new Error("FindOne failed");

      expect((findRes.data as any).key).toBe("test_interface_key");

      const updateRes = await db.crud.update(
        collection,
        docId,
        {
          value: { data: "updated_value_data" },
        } as any,
        { tenantId: TEST_TENANT },
      );

      expect(updateRes.success).toBe(true);
      if (!updateRes.success) throw new Error("Update failed");

      const refetchAfterUpdate = await db.crud.findOne(collection, {
        _id: docId,
        tenantId: TEST_TENANT,
      } as any);

      expect(refetchAfterUpdate.success).toBe(true);
      if (!refetchAfterUpdate.success || !refetchAfterUpdate.data) {
        throw new Error("Refetch after update failed");
      }

      const updatedValue = normalizeStoredValue((refetchAfterUpdate.data as any).value);
      expect(updatedValue?.data ?? updatedValue).toBe("updated_value_data");

      const countRes = await db.crud.count(collection, { key: "test_interface_key" } as any, {
        tenantId: TEST_TENANT,
      });

      expect(countRes.success).toBe(true);
      if (!countRes.success) throw new Error("Count failed");

      expect(countRes.data).toBeGreaterThan(0);

      const existsRes = await db.crud.exists(collection, { _id: docId } as any, {
        tenantId: TEST_TENANT,
      });

      expect(existsRes.success).toBe(true);
      if (!existsRes.success) throw new Error("Exists failed");

      expect(existsRes.data).toBe(true);

      let deleteRes;
      try {
        deleteRes = await db.crud.delete(collection, docId, {
          tenantId: TEST_TENANT,
        });
      } catch (err: any) {
        console.error("DELETE CRASHED. Error keys:", err ? Object.keys(err) : "null");
        console.error("Error message:", err?.message);
        throw err;
      }

      expect(deleteRes.success).toBe(true);
    });

    it("should enforce strict multi-tenant isolation", async () => {
      if (!db?.crud) return;

      const collection = "system_preferences";
      const testId = `tenant-pref-${Date.now()}` as any;
      const testDoc = {
        _id: testId as DatabaseId,
        key: `tenant_isolated_key_${testId}`,
        value: { data: "tenant_a_data" },
        scope: "system",
        visibility: "private",
        tenantId: "tenant-a",
      };

      // Insert under Tenant A
      const insertRes = await db.crud.insert(collection, testDoc as any, {
        tenantId: "tenant-a" as DatabaseId,
      });
      expect(insertRes.success).toBe(true);

      // Try to find under Tenant B (should return null/not found)
      const findResB = await db.crud.findOne(collection, {
        _id: testId,
        tenantId: "tenant-b" as DatabaseId,
      } as any);
      if (findResB.success) {
        expect(findResB.data).toBeNull();
      }

      // Try to update under Tenant B (should return success: false or not found)
      const updateResB = await db.crud.update(
        collection,
        testId,
        { value: { data: "hacked" } } as any,
        { tenantId: "tenant-b" as DatabaseId },
      );
      expect(updateResB.success).toBe(false);

      // Clean up under Tenant A
      const deleteResA = await db.crud.delete(collection, testId, {
        tenantId: "tenant-a" as DatabaseId,
      });
      expect(deleteResA.success).toBe(true);
    });

    it("should support Direct-to-Wire point stream with structural parity", async () => {
      if (!db?.crud) return;

      const collection = "system_preferences";
      const testId = `wire-test-${Date.now()}` as any;
      const testDoc = {
        _id: testId as DatabaseId,
        key: `wire_key_${testId}`,
        value: { title: "Wire Streaming", priority: 1 },
        scope: "system",
        visibility: "private",
        tenantId: TEST_TENANT,
      };

      // 1. Insert record
      const insertRes = await db.crud.insert(collection, testDoc as any, {
        tenantId: TEST_TENANT,
      });
      expect(insertRes.success).toBe(true);

      // 2. Point wire stream
      const wire = requireWireMethods(db.crud, currentDbType);
      const pointWire = unwrapResult(
        await wire.findPointWireStream(collection, testId, {
          tenantId: TEST_TENANT,
        }),
      );
      expect(pointWire).not.toBeNull();
      expect(typeof pointWire!.wireBody).toBe("string");
      expect(pointWire!.etag).toBeDefined();

      const parsedPoint = JSON.parse(pointWire!.wireBody);
      expect(parsedPoint.success).toBe(true);
      expect(parsedPoint.data._id).toBe(String(testId));

      // 3. Tenant isolation with point wire stream
      // A cross-tenant read is a definitive wire miss: engines that run the
      // compiled statement answer `RECORD_NOT_FOUND` (the code the read lane
      // matches on to build its `200 {success:true,data:null}` envelope), while
      // engines that decline the fast path fall back to `findOne` and answer
      // success with a null payload. Either way no body may cross the tenant
      // boundary, so assert the payload and pin the sentinel.
      const otherTenantWire = await wire.findPointWireStream(collection, testId, {
        tenantId: "other-tenant" as unknown as DatabaseId,
      });
      const otherTenantBody = otherTenantWire.success ? otherTenantWire.data : null;
      expect(
        otherTenantBody,
        `cross-tenant wire read must not serve a body (${currentDbType})`,
      ).toBeNull();
      if (!otherTenantWire.success) {
        expect(otherTenantWire.error?.code).toBe("RECORD_NOT_FOUND");
      }

      // Cleanup
      await db.crud.delete(collection, testId, { tenantId: TEST_TENANT });
    });
  });

  describe("Utility & Consistency Contract", () => {
    it("should generate unique IDs consistently", () => {
      if (!db?.utils) return;

      const id = db.utils.generateId();
      const secondId = db.utils.generateId();

      expect(id).toBeDefined();
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
      expect(id).not.toBe(secondId);
    });

    it("should normalize paths according to system spec", () => {
      if (!db?.utils) return;

      const raw = "//media///folder/subfolder/";
      const expected = "media/folder/subfolder";

      const normalized = db.utils.normalizePath(raw).replace(/^\/+|\/+$/g, "");
      expect(normalized).toBe(expected);
    });
  });
});
