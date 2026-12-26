/**
 * @file tests/unit/security/db-multitenant-hardening.test.ts
 * @description Regression tests for Wave E database adapter & multi-tenant isolation hardening.
 *
 * Features:
 * - Item 1: Process-wide mutable currentTenantId elimination (ALS + tx-local GUC + transaction proxy)
 * - Item 2: PostgreSQL TENANT_RLS_ENABLED env sync check in isTenantRlsEnforced()
 * - Item 3: PostgreSQL FTS weight SQL injection validation
 * - Item 4: MongoDB equality-form $lookup, $graphLookup, $out/$merge, and media-module sanitization
 * - Item 5: Cross-tenant isolation in Drafts, Revisions, Nodes, Jobs, Themes, Auth, and SQL FTS
 * - Item 6: Recursive dynamic tenant guard proxy, count() estimate leak, and executeSqlFindOne scope conflict
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CasingCache } from "drizzle-orm/casing";
import { sveltyJobs } from "@src/databases/sqlite/schema";
import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseAdapter,
  DatabaseId,
  FindOptions,
} from "@src/databases/db-interface";
import {
  applyAdapterTenantContext,
  forTenant,
  runWithTenantAdapter,
} from "@src/databases/tenant-adapter";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { isTenantRlsEnforced, resetTenantRlsModeCache } from "@src/databases/tenant-rls";
import { PostgresFtsAdapter } from "@src/databases/postgresql/fts-adapter";
import { TransactionModule as PostgresTransactionModule } from "@src/databases/postgresql/transaction-module";
import { PostgresAdapterCore } from "@src/databases/postgresql/adapter-core";
import { AdapterCore as MariaDbAdapterCore } from "@src/databases/mariadb/adapter-core";
import { sanitizeAggregationPipeline } from "@src/utils/security/mongo-sanitize";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import { MongoMediaModule } from "@src/databases/mongodb/media-module";
import { MongoContentModule } from "@src/databases/mongodb/content-module";
import { ApiKeyAdapter } from "@src/databases/mongodb/auth-api-key";
import { SessionAdapter } from "@src/databases/mongodb/auth-session";
import { TokenAdapter } from "@src/databases/mongodb/auth-token";
import { RelationalContentModule } from "@src/databases/core/relational-content";
import { RelationalSystemModule } from "@src/databases/core/relational-system";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";
import { buildFtsFilterSql } from "@src/databases/core/sql-fts-helpers";
import { createTenantGuardedNamespace, resetGuardCache } from "@src/databases/crud-tenant-guard";
import { shouldUseEstimateCount } from "@src/databases/core/page-utils";
import {
  executeSqlCount,
  executeSqlFindOne,
  type SqlCrudReadContext,
} from "@src/databases/core/sql-crud-read";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";

type TestGlobal = typeof globalThis & {
  __privateEnv?: Record<string, unknown>;
};

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => (globalThis as TestGlobal).__privateEnv,
  setPrivateEnv: (env: Record<string, unknown>) => {
    (globalThis as TestGlobal).__privateEnv = env;
  },
  loadPrivateConfig: () => Promise.resolve((globalThis as TestGlobal).__privateEnv),
  clearPrivateConfigCache: () => {},
}));

function setMultiTenant(enabled: boolean): void {
  (globalThis as TestGlobal).__privateEnv = { MULTI_TENANT: enabled };
  resetGuardCache();
  resetSafeQueryCache();
}

describe("Wave E: Database adapters & multi-tenant isolation hardening", () => {
  const originalRlsEnv = process.env.TENANT_RLS_ENABLED;

  beforeEach(() => {
    setMultiTenant(true);
    resetTenantRlsModeCache();
    delete process.env.TENANT_RLS_ENABLED;
  });

  afterEach(() => {
    if (originalRlsEnv === undefined) {
      delete process.env.TENANT_RLS_ENABLED;
    } else {
      process.env.TENANT_RLS_ENABLED = originalRlsEnv;
    }
    resetTenantRlsModeCache();
    setMultiTenant(false);
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Eliminate process-wide mutable currentTenantId concurrency race
  // =========================================================================
  describe("1. Request-scoped tenant binding & pool routing", () => {
    it("forTenant proxies transaction() and auto-injects defaultTenantId", async () => {
      const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>, _opts?: unknown) =>
        fn({}),
      );
      const rawAdapter = {
        crud: {},
        auth: {},
        content: {},
        media: {},
        collection: {},
        system: {},
        transaction,
      } as unknown as DatabaseAdapter;

      const bound = forTenant(rawAdapter, "tenant-a" as DatabaseId);
      await bound.transaction(async () => ({ success: true, data: "ok" }));

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(transaction.mock.calls[0][1]).toEqual({ tenantId: "tenant-a" });

      // Explicit tenantId and systemScope are preserved
      await bound.transaction(async () => ({ success: true, data: "ok" }), {
        tenantId: "tenant-b",
      });
      expect(transaction.mock.calls[1][1]).toEqual({ tenantId: "tenant-b" });

      const sysOpts = withSystemScope("scheduler");
      await bound.transaction(
        async () => ({ success: true, data: "ok" }),
        sysOpts as unknown as { tenantId?: string },
      );
      expect(transaction.mock.calls[2][1]).toBe(sysOpts);
    });

    it("applyAdapterTenantContext is a safe no-op and never mutates adapter state", () => {
      const setTenantContext = vi.fn();
      const rawAdapter = {
        crud: {},
        setTenantContext,
        currentTenantId: null,
      } as unknown as DatabaseAdapter;

      const result = applyAdapterTenantContext(rawAdapter, "tenant-a" as DatabaseId);
      expect(result).toBe(false);
      expect(setTenantContext).not.toHaveBeenCalled();
    });

    it("PostgreSQL TransactionModule binds tx-local set_config directly via txSql using options or ALS", async () => {
      const sqlCalls: Array<{ strings: readonly string[]; values: unknown[] }> = [];
      const txSql = (strings: TemplateStringsArray, ...values: unknown[]) => {
        sqlCalls.push({ strings: [...strings], values });
        return Promise.resolve([]);
      };
      const setTenantContext = vi.fn();
      const core = {
        isConnected: () => true,
        sql: {},
        setTenantContext,
        db: {
          transaction: async (cb: (tx: unknown) => Promise<unknown>) =>
            cb({ session: { client: txSql } }),
        },
        wrap: async <T>(fn: () => Promise<T>) => ({ success: true as const, data: await fn() }),
      } as unknown as PostgresAdapterCore;

      const txMod = new PostgresTransactionModule(core);

      // 1) Explicit tenantId in options
      await txMod.execute(async () => ({ success: true, data: "ok" }), {
        tenantId: "tenant-explicit",
      });
      expect(setTenantContext).not.toHaveBeenCalled();
      expect(sqlCalls).toHaveLength(1);
      expect(sqlCalls[0].strings.join("")).toContain("set_config('app.tenant_id'");
      expect(sqlCalls[0].strings.join("")).toContain(", true)");
      expect(sqlCalls[0].values).toEqual(["tenant-explicit"]);

      // 2) Fallback to ALS when options.tenantId is omitted
      sqlCalls.length = 0;
      const bound = forTenant(
        { crud: {} } as unknown as DatabaseAdapter,
        "tenant-als" as DatabaseId,
      );
      await runWithTenantAdapter(bound, () =>
        txMod.execute(async () => ({ success: true, data: "ok" })),
      );
      expect(setTenantContext).not.toHaveBeenCalled();
      expect(sqlCalls).toHaveLength(1);
      expect(sqlCalls[0].values).toEqual(["tenant-als"]);
    });

    it("PostgreSQL setTenantContext never runs session-level set_config(..., false) on a pooled connection", async () => {
      const poolSql = vi.fn();
      const fakeCore = Object.create(PostgresAdapterCore.prototype) as unknown as {
        sql: unknown;
        setTenantContext: (tenantId: string) => Promise<void>;
      };
      fakeCore.sql = poolSql;

      await fakeCore.setTenantContext("tenant-a");
      expect(poolSql).not.toHaveBeenCalled();
    });

    it("PostgreSQL getSql and MariaDB getRawExec resolve dedicated tenant pools from explicit arg or ALS concurrently", async () => {
      const pgPrimary = { id: "pg-primary" };
      const pgPoolA = { id: "pg-tenant-a" };
      const pgPoolB = { id: "pg-tenant-b" };
      const pgCore = Object.create(PostgresAdapterCore.prototype) as unknown as {
        sql: unknown;
        allReplicaSqls: unknown[];
        _tenantPools: { acquire: (t: string) => unknown };
        getSql: (mode?: "read" | "write", tenantId?: string) => unknown;
      };
      pgCore.sql = pgPrimary;
      pgCore.allReplicaSqls = [];
      pgCore._tenantPools = {
        acquire: (t: string) =>
          t === "tenant-a" ? pgPoolA : t === "tenant-b" ? pgPoolB : undefined,
      };

      // Explicit tenantId wins
      expect(pgCore.getSql("write", "tenant-a")).toBe(pgPoolA);
      expect(pgCore.getSql("write", "tenant-b")).toBe(pgPoolB);

      // Concurrent ALS isolation
      const boundA = forTenant(
        { crud: {} } as unknown as DatabaseAdapter,
        "tenant-a" as DatabaseId,
      );
      const boundB = forTenant(
        { crud: {} } as unknown as DatabaseAdapter,
        "tenant-b" as DatabaseId,
      );
      const [resA, resB] = await Promise.all([
        runWithTenantAdapter(boundA, async () => {
          await Promise.resolve();
          return pgCore.getSql("write");
        }),
        runWithTenantAdapter(boundB, async () => {
          await Promise.resolve();
          return pgCore.getSql("write");
        }),
      ]);
      expect(resA).toBe(pgPoolA);
      expect(resB).toBe(pgPoolB);

      // MariaDB getRawExec routes via explicit options.tenantId or ALS
      const mariaExecA = vi.fn().mockResolvedValue([[]]);
      const mariaExecPrimary = vi.fn().mockResolvedValue([[]]);
      const mariaCore = Object.create(MariaDbAdapterCore.prototype) as unknown as {
        pool: unknown;
        _tenantPools: { get: (k: string) => unknown };
        getRawExec: (
          options?: BaseQueryOptions,
        ) => (sql: string, params?: unknown[]) => Promise<unknown>;
      };
      mariaCore.pool = { execute: mariaExecPrimary };
      mariaCore._tenantPools = {
        get: (t: string) => (t === "tenant-a" ? { execute: mariaExecA } : undefined),
      };

      await mariaCore.getRawExec({ tenantId: "tenant-a" as DatabaseId })("SELECT 1", []);
      expect(mariaExecA).toHaveBeenCalledTimes(1);
      expect(mariaExecPrimary).not.toHaveBeenCalled();

      await runWithTenantAdapter(boundA, () => mariaCore.getRawExec({})("SELECT 1", []));
      expect(mariaExecA).toHaveBeenCalledTimes(2);
    });
  });

  // =========================================================================
  // 2. PostgreSQL TENANT_RLS_ENABLED=true bug
  // =========================================================================
  describe("2. PostgreSQL TENANT_RLS_ENABLED env sync check", () => {
    it("isTenantRlsEnforced() reflects process.env.TENANT_RLS_ENABLED immediately", () => {
      expect(isTenantRlsEnforced()).toBe(false);

      process.env.TENANT_RLS_ENABLED = "true";
      expect(isTenantRlsEnforced()).toBe(true);

      process.env.TENANT_RLS_ENABLED = "1";
      expect(isTenantRlsEnforced()).toBe(true);

      process.env.TENANT_RLS_ENABLED = "false";
      expect(isTenantRlsEnforced()).toBe(false);
    });
  });

  // =========================================================================
  // 3. PostgreSQL FTS weight SQL injection
  // =========================================================================
  describe("3. PostgreSQL FTS weight validation", () => {
    it("rejects invalid weight values in search(), _getTsVectorExpr(), and ensureFtsProvisioned()", async () => {
      const unsafe = vi.fn().mockResolvedValue([]);
      const fakeAdapter = {
        sql: { unsafe },
        getTable: () => null,
        getColumn: () => null,
      };
      const fts = new PostgresFtsAdapter(fakeAdapter as never);

      await expect(
        fts.search("posts", "hello", {
          tenantId: "tenant-a",
          columns: [{ name: "title", weight: "A') OR 1=1--" as "A" }],
        }),
      ).rejects.toThrow(/Invalid PostgreSQL FTS weight/i);
      expect(unsafe).not.toHaveBeenCalled();

      const internal = fts as unknown as {
        _getTsVectorExpr: (
          table: unknown,
          cols: Array<{ name: string; weight?: string }>,
          lang: string,
        ) => string;
        ensureFtsProvisioned: (
          tableName: string,
          safeTable: string,
          table: unknown,
          cols: Array<{ name: string; weight: string }>,
          lang: string,
        ) => Promise<boolean>;
      };

      expect(() =>
        internal._getTsVectorExpr(null, [{ name: "title", weight: "Z" }], "english"),
      ).toThrow(/Invalid PostgreSQL FTS weight/i);

      await expect(
        internal.ensureFtsProvisioned(
          "posts",
          "posts",
          null,
          [{ name: "title", weight: "A'; DROP TABLE posts;--" }],
          "english",
        ),
      ).rejects.toThrow(/Invalid PostgreSQL FTS weight/i);
    });
  });

  // =========================================================================
  // 4. MongoDB $lookup (equality), $graphLookup, $out/$merge & media-module
  // =========================================================================
  describe("4. MongoDB aggregation & media query hardening", () => {
    it("blocks $out and $merge in sanitizeAggregationPipeline", () => {
      expect(() => sanitizeAggregationPipeline([{ $out: "other_tenant_coll" }])).toThrow(
        /forbidden operator: \$out/i,
      );
      expect(() =>
        sanitizeAggregationPipeline([{ $merge: { into: "other_tenant_coll" } }]),
      ).toThrow(/forbidden operator: \$merge/i);
    });

    it("injects tenantFilter into equality-form $lookup and $graphLookup.restrictSearchWithMatch", () => {
      const mockModel = { modelName: "posts", schema: {} };
      const crud = new MongoCrudMethods(mockModel as never, { mapQuery: (q) => q });
      const prepare = (
        crud as unknown as {
          prepareAggregationPipeline: (
            pipeline: unknown[],
            tenantFilter: Record<string, unknown>,
          ) => Array<Record<string, unknown>>;
        }
      ).prepareAggregationPipeline.bind(crud);

      const tenantFilter = { tenantId: "tenant-a", isDeleted: { $ne: true } };
      const result = prepare(
        [
          {
            $lookup: {
              from: "authors",
              localField: "authorId",
              foreignField: "_id",
              as: "author",
            },
          },
          {
            $graphLookup: {
              from: "categories",
              startWith: "$parentId",
              connectFromField: "parentId",
              connectToField: "_id",
              as: "ancestors",
            },
          },
          {
            $graphLookup: {
              from: "categories",
              startWith: "$parentId",
              connectFromField: "parentId",
              connectToField: "_id",
              as: "publishedAncestors",
              restrictSearchWithMatch: { status: "publish" },
            },
          },
        ],
        tenantFilter,
      );

      // result[0] is the prepended top-level $match
      expect(result[0]).toEqual({ $match: tenantFilter });

      const lookupStage = result[1].$lookup as { pipeline?: unknown[] };
      expect(lookupStage.pipeline).toEqual([{ $match: tenantFilter }]);

      const glWithoutExisting = result[2].$graphLookup as {
        restrictSearchWithMatch?: unknown;
      };
      expect(glWithoutExisting.restrictSearchWithMatch).toEqual(tenantFilter);

      const glWithExisting = result[3].$graphLookup as {
        restrictSearchWithMatch?: unknown;
      };
      expect(glWithExisting.restrictSearchWithMatch).toEqual({
        $and: [{ status: "publish" }, tenantFilter],
      });
    });

    it("MongoMediaModule runs sanitizeMongoQuery before find/countDocuments", async () => {
      const findMock = vi.fn();
      const countMock = vi.fn();
      const fakeModel = { find: findMock, countDocuments: countMock };
      const fakeAdapter = {
        _getOrCreateModel: () => fakeModel,
      };
      const mediaMod = new MongoMediaModule(fakeAdapter as never);

      // Inject a malicious $where operator via folderId into secureQuery
      const res = await mediaMod.getFiles({ $where: "this.password" } as unknown as DatabaseId, {
        tenantId: "tenant-a" as DatabaseId,
      });

      expect(res.success).toBe(false);
      expect(findMock).not.toHaveBeenCalled();
      expect(countMock).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 5. Cross-tenant isolation in Drafts, Revisions, Nodes, Jobs, Themes, Auth & FTS
  // =========================================================================
  describe("5. Cross-tenant isolation across content, system, auth, and FTS modules", () => {
    it("buildFtsFilterSql fails closed when tenantId is missing in multi-tenant mode", () => {
      expect(() => buildFtsFilterSql("sqlite", {})).toThrow(
        /TENANT_CONTEXT_MISSING|Security Violation/i,
      );
      expect(() => buildFtsFilterSql("mysql", {})).toThrow(
        /TENANT_CONTEXT_MISSING|Security Violation/i,
      );

      expect(buildFtsFilterSql("sqlite", { tenantId: "tenant-a" })).toContain(
        `"tenantId" = 'tenant-a'`,
      );
      expect(buildFtsFilterSql("sqlite", { tenantId: null })).toContain(`"tenantId" IS NULL`);
    });

    it("RelationalContentModule fails closed on drafts.publish*, revisions.* without tenantId", async () => {
      const wrap = async <T>(fn: () => Promise<T>) => {
        try {
          return { success: true as const, data: await fn() };
        } catch (error) {
          return {
            success: false as const,
            message: error instanceof Error ? error.message : String(error),
            error: { code: "ERR", message: String(error) },
          };
        }
      };
      const fakeAdapter = {
        type: "sqlite",
        db: {},
        crud: {
          restore: vi.fn(),
          delete: vi.fn(),
          deleteMany: vi.fn(),
        },
        wrap,
        getPhysicalSelection: () => ({}),
      };
      const fakeSchema = {
        contentDrafts: { _id: "id", tenantId: "tenantId" },
        contentRevisions: { _id: "id", contentId: "contentId", tenantId: "tenantId" },
      };
      const mod = new RelationalContentModule(fakeAdapter as never, fakeSchema);

      const pubRes = await mod.drafts.publish("d1" as DatabaseId);
      expect(pubRes.success).toBe(false);

      const pubManyRes = await mod.drafts.publishMany(["d1" as DatabaseId]);
      expect(pubManyRes.success).toBe(false);

      await expect(mod.revisions.restore("r1" as DatabaseId)).rejects.toThrow(
        /Security Violation/i,
      );
      await expect(mod.revisions.delete("r1" as DatabaseId)).rejects.toThrow(/Security Violation/i);
      await expect(mod.revisions.deleteMany(["r1" as DatabaseId])).rejects.toThrow(
        /Security Violation/i,
      );
      const cleanupRes = await mod.revisions.cleanup("c1" as DatabaseId, 5);
      expect(cleanupRes.success).toBe(false);
    });

    it("MongoContentModule fails closed without = null defaults on nodes/drafts/revisions", async () => {
      const fakeModel = {
        modelName: "test",
        updateMany: vi.fn(),
        find: vi.fn(),
        deleteOne: vi.fn(),
        deleteMany: vi.fn(),
        reorderStructure: vi.fn(),
      };
      const fakeAdapter = {
        _getOrCreateModel: () => fakeModel,
        mapQuery: (q: unknown) => q,
      };
      const mod = new MongoContentModule(fakeAdapter as never);

      await expect(mod.nodes.getStructure("flat", {})).rejects.toThrow(/Security Violation/i);
      const delRes = await mod.nodes.delete("/posts", {});
      expect(delRes.success).toBe(false);
      const delManyRes = await mod.nodes.deleteMany(["/posts"], {});
      expect(delManyRes.success).toBe(false);
      const reorderRes = await mod.nodes.reorderStructure([
        { id: "1", parentId: null, order: 0, path: "/posts" },
      ]);
      expect(reorderRes.success).toBe(false);
      const pubManyRes = await mod.drafts.publishMany(["d1" as DatabaseId]);
      expect(pubManyRes.success).toBe(false);
      const revHistRes = await mod.revisions.getHistory("c1" as DatabaseId);
      expect(revHistRes.success).toBe(false);
      const revCleanupRes = await mod.revisions.cleanup("c1" as DatabaseId, 5);
      expect(revCleanupRes.success).toBe(false);
      await expect(mod.revisions.delete("r1" as DatabaseId)).rejects.toThrow(/Security Violation/i);
    });

    it("RelationalSystemModule fails closed on jobs.getById/count/update and themes.uninstall/update", async () => {
      const wrap = async <T>(fn: () => Promise<T>) => {
        try {
          return { success: true as const, data: await fn() };
        } catch (error) {
          return {
            success: false as const,
            message: error instanceof Error ? error.message : String(error),
            error: { code: "ERR", message: String(error) },
          };
        }
      };
      const fakeAdapter = {
        type: "sqlite",
        db: {},
        wrap,
        getPhysicalSelection: () => ({}),
      };
      const fakeSchema = {
        sveltyJobs: { _id: "id", tenantId: "tenantId", status: "status", taskType: "taskType" },
        themes: { _id: "id", tenantId: "tenantId" },
      };
      const mod = new RelationalSystemModule(fakeAdapter as never, fakeSchema);

      expect((await mod.jobs.getById("j1" as DatabaseId)).success).toBe(false);
      expect((await mod.jobs.count({})).success).toBe(false);
      expect((await mod.jobs.update("j1" as DatabaseId, { status: "running" })).success).toBe(
        false,
      );
      expect((await mod.themes.uninstall("t1" as DatabaseId)).success).toBe(false);
      expect((await mod.themes.update("t1" as DatabaseId, { name: "Dark" })).success).toBe(false);
    });

    it("RelationalAuthModule and MongoDB auth adapters fail closed without tenantId", async () => {
      const wrap = async <T>(fn: () => Promise<T>) => {
        try {
          return { success: true as const, data: await fn() };
        } catch (error) {
          return {
            success: false as const,
            message: error instanceof Error ? error.message : String(error),
            error: { code: "ERR", message: String(error) },
          };
        }
      };
      const fakeAdapter = {
        type: "sqlite",
        db: {},
        wrap,
        getPhysicalSelection: () => ({}),
      };
      const fakeSchema = {
        authTokens: {
          _id: "id",
          token: "token",
          consumed: "consumed",
          expires: "expires",
          tenantId: "tenantId",
        },
        authSessions: {
          _id: "id",
          user_id: "user_id",
          expires: "expires",
          tenantId: "tenantId",
        },
        authApiKeys: {
          _id: "id",
          hash: "hash",
          revoked: "revoked",
          userId: "userId",
          tenantId: "tenantId",
        },
      };
      const sqlAuth = new RelationalAuthModule(fakeAdapter as never, fakeSchema);

      expect((await sqlAuth.getTokenByValue("raw-token")).success).toBe(false);
      expect((await sqlAuth.getTokenById("tok-1" as DatabaseId)).success).toBe(false);
      expect((await sqlAuth.getTokenData("raw-token")).success).toBe(false);
      expect((await sqlAuth.getSessionTokenData("sess-1" as DatabaseId)).success).toBe(false);
      expect(
        (await sqlAuth.rotateToken("sess-1", "2099-01-01T00:00:00.000Z" as never)).success,
      ).toBe(false);
      expect((await sqlAuth.listApiKeys({})).success).toBe(false);
      expect((await sqlAuth.getApiKey("hash-1")).success).toBe(false);

      // MongoDB auth adapters fail closed too
      const mongoApiKey = new ApiKeyAdapter();
      expect((await mongoApiKey.listApiKeys({})).success).toBe(false);

      const mongoSession = new SessionAdapter();
      expect((await mongoSession.getSessionTokenData("sess-1" as DatabaseId)).success).toBe(false);
      expect((await mongoSession.invalidateAllUserSessions("u1" as DatabaseId)).success).toBe(
        false,
      );

      const mongoToken = new TokenAdapter();
      expect((await mongoToken.getTokenById("tok-1" as DatabaseId)).success).toBe(false);
      expect((await mongoToken.deleteTokens(["tok-1" as DatabaseId])).success).toBe(false);
      expect((await mongoToken.blockTokens(["tok-1" as DatabaseId])).success).toBe(false);
    });
  });

  // =========================================================================
  // 6. Tenant guard proxy, count() estimate leak & executeSqlFindOne conflict
  // =========================================================================
  describe("6. Recursive dynamic tenant guard, count estimate leak, and executeSqlFindOne", () => {
    it("createTenantGuardedNamespace dynamically enforces MULTI_TENANT and recursively wraps sub-namespaces", () => {
      setMultiTenant(false);
      const publish = vi.fn().mockReturnValue("ok");
      const rawNs = {
        drafts: {
          publish,
        },
      };

      // Wrapped while MULTI_TENANT is false
      const guarded = createTenantGuardedNamespace(rawNs, "reject", "content");
      expect(guarded.drafts.publish("d1", {})).toBe("ok");

      // Toggle MULTI_TENANT on dynamically without re-wrapping
      setMultiTenant(true);
      expect(() => guarded.drafts.publish("d1", {})).toThrow(/Security Violation/i);
      expect(guarded.drafts.publish("d1", { tenantId: "tenant-a" })).toBe("ok");
    });

    it("shouldUseEstimateCount returns false for tenantId: null and whenever MULTI_TENANT is on", () => {
      setMultiTenant(false);
      expect(shouldUseEstimateCount({}, { mode: "auto" })).toBe(true);
      expect(shouldUseEstimateCount({}, { mode: "auto", tenantId: null })).toBe(false);

      setMultiTenant(true);
      expect(shouldUseEstimateCount({}, { mode: "estimate" })).toBe(false);
      expect(shouldUseEstimateCount({}, { mode: "auto" })).toBe(false);
    });

    it("executeSqlCount and MongoCrudMethods.count call assertTenantContext before estimate branch", async () => {
      const estimateTableRows = vi.fn().mockResolvedValue(999);
      const sqlCtx = {
        wrap: async <T>(fn: () => Promise<T>) => {
          try {
            return { success: true as const, data: await fn() };
          } catch (error) {
            return {
              success: false as const,
              message: error instanceof Error ? error.message : String(error),
              error: { code: "COUNT_FAILED", message: String(error) },
            };
          }
        },
        getTable: () => ({}),
        estimateTableRows,
      } as unknown as SqlCrudReadContext;

      const sqlRes = await executeSqlCount(sqlCtx, "posts", {}, { mode: "estimate" });
      expect(sqlRes.success).toBe(false);
      expect(estimateTableRows).not.toHaveBeenCalled();

      const estimatedDocumentCount = vi.fn().mockResolvedValue(999);
      const mongoCrud = new MongoCrudMethods(
        {
          modelName: "posts",
          estimatedDocumentCount,
        } as never,
        { mapQuery: (q) => q },
      );
      const mongoRes = await mongoCrud.count({}, { mode: "estimate" });
      expect(mongoRes.success).toBe(false);
      expect(estimatedDocumentCount).not.toHaveBeenCalled();
    });

    it("executeSqlFindOne preserves explicit global scope (tenantId: null) and returns null on tenant conflict", async () => {
      const findById = vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } });
      const ctx = {
        hooks: [],
        findById,
      } as unknown as SqlCrudReadContext;

      // Global scope (options.tenantId === null) vs query.tenantId === "tenant-a" -> conflict => null
      const conflictGlobal = await executeSqlFindOne<BaseEntity>(
        ctx,
        "posts",
        { _id: "1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
        { tenantId: null } as FindOptions<BaseEntity>,
      );
      expect(conflictGlobal).toEqual({ success: true, data: null });
      expect(findById).not.toHaveBeenCalled();

      // Explicit tenant-b vs query.tenantId === "tenant-a" -> conflict => null
      const conflictTenant = await executeSqlFindOne<BaseEntity>(
        ctx,
        "posts",
        { _id: "1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
        { tenantId: "tenant-b" as DatabaseId } as FindOptions<BaseEntity>,
      );
      expect(conflictTenant).toEqual({ success: true, data: null });
      expect(findById).not.toHaveBeenCalled();

      // Matching tenantId proceeds to findById
      const matching = await executeSqlFindOne<BaseEntity>(
        ctx,
        "posts",
        { _id: "1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
        { tenantId: "tenant-a" as DatabaseId } as FindOptions<BaseEntity>,
      );
      expect(matching.success).toBe(true);
      expect(findById).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 7. Mutation-hardening: filter vs options tenant precedence
  // =========================================================================
  describe("7. Tenant scope precedence in jobs.count and Mongo listApiKeys", () => {
    function renderSqlCondition(cond: unknown): string {
      const renderable = cond as {
        toQuery?: (config: {
          casing: CasingCache;
          escapeName: (name: string) => string;
          escapeParam: (num: number, value: unknown) => string;
          escapeString: (str: string) => string;
        }) => { sql: unknown; params?: unknown[] };
      };
      if (cond && typeof renderable.toQuery === "function") {
        try {
          const rendered = renderable.toQuery({
            casing: new CasingCache(),
            escapeName: (name: string) => `"${name}"`,
            escapeParam: (num: number) => `$${num}`,
            escapeString: (str: string) => `'${str}'`,
          });
          return `${String(rendered.sql)} ${JSON.stringify(rendered.params ?? [])}`;
        } catch {
          /* fall through */
        }
      }
      return String(cond);
    }

    function createSystemHarness() {
      const whereConditions: unknown[] = [];
      const db = {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            $dynamic: vi.fn(() => ({
              where: vi.fn((cond: unknown) => {
                whereConditions.push(cond);
                return Promise.resolve([{ count: 3 }]);
              }),
            })),
          })),
        })),
      };
      const wrap = async <T>(fn: () => Promise<T>) => {
        try {
          return { success: true as const, data: await fn() };
        } catch (error) {
          return {
            success: false as const,
            message: error instanceof Error ? error.message : String(error),
            error: { code: "ERR", message: String(error) },
          };
        }
      };
      const mod = new RelationalSystemModule(
        { type: "sqlite", db, wrap, getPhysicalSelection: () => ({}) } as never,
        { sveltyJobs },
      );
      return { mod, whereConditions };
    }

    it("jobs.count uses options.tenantId when the filter carries no tenantId", async () => {
      const { mod, whereConditions } = createSystemHarness();

      const result = await mod.jobs.count(
        { status: "pending" },
        { tenantId: "tenant-a" as DatabaseId },
      );

      expect(result.success).toBe(true);
      if (result.success) expect(result.data).toBe(3);
      expect(whereConditions).toHaveLength(1);
      expect(renderSqlCondition(whereConditions[0])).toContain("tenant-a");
    });

    it("jobs.count lets an explicit filter.tenantId override options.tenantId", async () => {
      const { mod, whereConditions } = createSystemHarness();

      const result = await mod.jobs.count(
        { tenantId: "tenant-b" as DatabaseId },
        { tenantId: "tenant-a" as DatabaseId },
      );

      expect(result.success).toBe(true);
      const sql = renderSqlCondition(whereConditions[0]);
      expect(sql).toContain("tenant-b");
      expect(sql).not.toContain("tenant-a");
    });

    it("Mongo ApiKeyAdapter.listApiKeys scopes by options.tenantId when filter.tenantId is undefined", async () => {
      const find = vi.fn((_filter: Record<string, unknown>) => ({
        sort: vi.fn(() => ({ lean: async () => [{ _id: "key-1", tenantId: "tenant-a" }] })),
      }));
      const adapter = new ApiKeyAdapter();
      adapter.setModel({ models: { auth_api_keys: { find } }, model: vi.fn() } as never);

      const result = await adapter.listApiKeys({}, { tenantId: "tenant-a" as DatabaseId });

      expect(result.success).toBe(true);
      expect(find).toHaveBeenCalledTimes(1);
      const filter = find.mock.calls[0][0] as Record<string, unknown>;
      expect(filter.tenantId).toBe("tenant-a");
    });

    it("Mongo ApiKeyAdapter.listApiKeys prefers an explicit filter.tenantId over options.tenantId", async () => {
      const find = vi.fn((_filter: Record<string, unknown>) => ({
        sort: vi.fn(() => ({ lean: async () => [] })),
      }));
      const adapter = new ApiKeyAdapter();
      adapter.setModel({ models: { auth_api_keys: { find } }, model: vi.fn() } as never);

      await adapter.listApiKeys(
        { tenantId: "tenant-b" as DatabaseId },
        { tenantId: "tenant-a" as DatabaseId },
      );
      expect((find.mock.calls[0][0] as Record<string, unknown>).tenantId).toBe("tenant-b");

      await adapter.listApiKeys({ tenantId: null }, { tenantId: "tenant-a" as DatabaseId });
      expect(find.mock.calls[1][0]).toHaveProperty("tenantId", null);
    });
  });
});
