/**
 * @file tests/unit/databases/relational-auth-hardening-coverage.test.ts
 * @description Coverage for the tenant-filtered RelationalAuthModule methods
 * that route through the centralized `applyTenantFilter` helper: session
 * invalidation/listing, token deletion/blocking, and API-key reads/mutations.
 *
 * Features:
 * - Fake Drizzle db records delete/update/select chains without a live database
 * - Every tenant-filtered auth operation runs with an explicit tenantId
 * - SQLite table fixtures supply real Drizzle column metadata for condition builders
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";
import type { BaseQueryOptions, DatabaseId } from "@src/databases/db-interface";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";

const authSessions = sqliteTable("auth_sessions", {
  _id: text("_id").primaryKey(),
  user_id: text("user_id"),
  expires: integer("expires"),
  tenantId: text("tenantId"),
});

const authTokens = sqliteTable("auth_tokens", {
  _id: text("_id").primaryKey(),
  token: text("token"),
  user_id: text("user_id"),
  type: text("type"),
  consumed: integer("consumed", { mode: "boolean" }),
  blocked: integer("blocked", { mode: "boolean" }),
  expires: integer("expires"),
  tenantId: text("tenantId"),
});

const authApiKeys = sqliteTable("auth_api_keys", {
  _id: text("_id").primaryKey(),
  hash: text("hash"),
  revoked: integer("revoked", { mode: "boolean" }),
  userId: text("userId"),
  tenantId: text("tenantId"),
  createdAt: integer("createdAt"),
  updatedAt: integer("updatedAt"),
  lastUsedAt: integer("lastUsedAt"),
  lastUsedIp: text("lastUsedIp"),
  usageCount: integer("usageCount"),
});

interface SelectChain extends Promise<unknown[]> {
  limit: (count: number) => Promise<unknown[]>;
}

function makeSelectChain(rows: unknown[] = []): SelectChain {
  const promise = Promise.resolve(rows) as SelectChain;
  promise.limit = vi.fn(async () => rows.slice(0, 1));
  return promise;
}

function makeHarness() {
  const deleteWhere = vi.fn(async () => ({ changes: 1 }));
  const updateWhere = vi.fn(async () => ({ changes: 1 }));
  const setValues = vi.fn((_values: Record<string, unknown>) => ({ where: updateWhere }));
  const selectWhere = vi.fn(() => makeSelectChain([]));
  const db = {
    delete: vi.fn(() => ({ where: deleteWhere })),
    update: vi.fn(() => ({ set: setValues })),
    select: vi.fn(() => ({
      from: vi.fn(() => ({ where: selectWhere })),
    })),
  };
  const adapter = {
    db,
    type: "sqlite",
    getPhysicalSelection: (table: unknown) => table,
    wrap: async <T>(fn: () => Promise<T>) => {
      try {
        return { success: true as const, data: await fn() };
      } catch (error) {
        return {
          success: false as const,
          message: error instanceof Error ? error.message : String(error),
          error: { code: "ERR", message: String(error) },
        };
      }
    },
  };
  const module = new RelationalAuthModule(adapter as never, {
    authSessions,
    authTokens,
    authApiKeys,
  });
  return { module, db, deleteWhere, updateWhere, setValues, selectWhere };
}

const tenantScope = { tenantId: "tenant-a" as DatabaseId } as BaseQueryOptions;

describe("RelationalAuthModule tenant-filter coverage", () => {
  beforeEach(() => {
    resetSafeQueryCache();
  });

  describe("sessions", () => {
    it("scopes invalidateAllUserSessions with applyTenantFilter", async () => {
      const { module, db, deleteWhere } = makeHarness();

      const res = await module.invalidateAllUserSessions("u1" as DatabaseId, tenantScope);

      expect(res.success).toBe(true);
      expect(db.delete).toHaveBeenCalledWith(authSessions);
      expect(deleteWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes getActiveSessions with applyTenantFilter", async () => {
      const { module, selectWhere } = makeHarness();

      const res = await module.getActiveSessions("u1" as DatabaseId, tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data).toEqual([]);
      expect(selectWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes getAllActiveSessions with applyTenantFilter", async () => {
      const { module, selectWhere } = makeHarness();

      const res = await module.getAllActiveSessions(tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data).toEqual([]);
      expect(selectWhere).toHaveBeenCalledTimes(1);
    });
  });

  describe("tokens", () => {
    it("scopes deleteToken with applyTenantFilter", async () => {
      const { module, deleteWhere } = makeHarness();

      const res = await module.deleteToken("token-1" as DatabaseId, tenantScope);

      expect(res.success).toBe(true);
      expect(deleteWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes deleteTokens with applyTenantFilter", async () => {
      const { module, deleteWhere } = makeHarness();

      const res = await module.deleteTokens(["token-1", "token-2"] as DatabaseId[], tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data.deletedCount).toBe(1);
      expect(deleteWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes blockTokens with applyTenantFilter", async () => {
      const { module, db, updateWhere } = makeHarness();

      const res = await module.blockTokens(["token-1"] as DatabaseId[], tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data.modifiedCount).toBe(1);
      expect(db.update).toHaveBeenCalledWith(authTokens);
      expect(updateWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes unblockTokens with applyTenantFilter", async () => {
      const { module, updateWhere } = makeHarness();

      const res = await module.unblockTokens(["token-1"] as DatabaseId[], tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data.modifiedCount).toBe(1);
      expect(updateWhere).toHaveBeenCalledTimes(1);
    });
  });

  describe("api keys", () => {
    it("scopes getApiKeyById with applyTenantFilter", async () => {
      const { module, selectWhere } = makeHarness();

      const res = await module.getApiKeyById("key-1" as DatabaseId, tenantScope);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data).toBeNull();
      expect(selectWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes revokeApiKey with applyTenantFilter", async () => {
      const { module, updateWhere } = makeHarness();

      const res = await module.revokeApiKey("key-1" as DatabaseId, tenantScope);

      expect(res.success).toBe(true);
      expect(updateWhere).toHaveBeenCalledTimes(1);
    });

    it("scopes updateApiKeyUsage with applyTenantFilter", async () => {
      const { module, db, updateWhere, setValues } = makeHarness();

      const res = await module.updateApiKeyUsage("key-1" as DatabaseId, "127.0.0.1", tenantScope, {
        usageCount: 2,
        lastUsedAt: new Date("2026-01-02T00:00:00.000Z"),
      });

      expect(res.success).toBe(true);
      expect(db.update).toHaveBeenCalledWith(authApiKeys);
      expect(updateWhere).toHaveBeenCalledTimes(1);
      const setArg = setValues.mock.calls[0][0] as Record<string, unknown>;
      expect(setArg.lastUsedIp).toBe("127.0.0.1");
    });
  });
});
