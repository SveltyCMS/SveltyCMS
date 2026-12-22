/**
 * @file tests/unit/databases/relational-auth-session-mutations.test.ts
 * @description Unit coverage for the single-statement auth-session mutations and
 * tenant isolation on session deletion/validation.
 *
 * Rotation swaps the session id in place (only `_id` + `expires` are SET, so
 * every other column carries over byte-identical), expiry updates use
 * UPDATE … RETURNING where supported, token-data reads project only the needed
 * columns, and expired-session cleanup reports the real affected-row count.
 *
 * Tenant isolation: a tenant-scoped `deleteSession` must not delete another
 * tenant's session row by id; the delete routes through `applyTenantFilter`
 * only when a tenant is supplied, while the tenant-less logout / session-rotation
 * path (raw id delete) stays untouched. The raw `validateSession` fast path must
 * carry the same tenant predicate as the Drizzle fallback.
 *
 * Features:
 * - rotateToken: one UPDATE, only `_id` + `expires` mutated
 * - updateSessionExpiry: RETURNING path vs fallback, `nowISODateString`
 * - getSessionTokenData: projected `expires`/`user_id` (+ persisted AMR columns),
 *   legacy rows without AMR, missing session → null
 * - deleteExpiredSessions: real `rowsAffected`
 * - deleteSession: tenant-scoped `applyTenantFilter` vs unscoped tenant-less delete
 * - validateSession raw path: non-null tenantId bind, null tenantId `IS NULL`,
 *   and unscoped query when no tenant is supplied
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

vi.mock("@src/databases/core/relational-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/core/relational-utils")>();
  return {
    ...actual,
    applyTenantFilter: vi.fn(actual.applyTenantFilter),
  };
});

import { applyTenantFilter } from "@src/databases/core/relational-utils";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";
import { SQLITE_DIALECT } from "@src/databases/core/sql-query-builder";

const authSessions = sqliteTable("auth_sessions", {
  _id: text("_id").primaryKey(),
  user_id: text("user_id"),
  expires: integer("expires"),
  tenantId: text("tenantId"),
  userAgent: text("userAgent"),
  deviceId: text("deviceId"),
  ipAddress: text("ipAddress"),
  amr: text("amr"),
  mfaVerifiedAt: integer("mfaVerifiedAt"),
  createdAt: integer("createdAt"),
  updatedAt: integer("updatedAt"),
});

/** Shared RelationalAuthModule fixture: mocked adapter + session schema. */
function makeAuthModule(
  db: Record<string, unknown>,
  extraAdapter: Record<string, unknown> = {},
): RelationalAuthModule {
  const adapter = {
    db,
    type: "sqlite",
    getPhysicalSelection: (table: unknown) => table,
    wrap: async (fn: () => Promise<unknown>) => {
      try {
        return { success: true as const, data: await fn() };
      } catch (error) {
        return {
          success: false as const,
          error: { code: "ERR", message: String(error) },
        };
      }
    },
    ...extraAdapter,
  };
  return new RelationalAuthModule(adapter as never, { authSessions });
}

function makeRawAuthModule(
  rawExecute: (sql: string, params?: unknown[]) => Promise<unknown[]>,
): RelationalAuthModule {
  return makeAuthModule(
    {},
    {
      sqlDialect: SQLITE_DIALECT,
      raw: { execute: rawExecute },
    },
  );
}

describe("RelationalAuthModule session mutations", () => {
  beforeEach(() => {
    vi.mocked(applyTenantFilter).mockClear();
  });

  describe("rotateToken", () => {
    it("rotates with a single UPDATE touching only _id and expires", async () => {
      const updateWhere = vi.fn().mockResolvedValue({ changes: 1 });
      const updateSet = vi.fn((_data: Record<string, unknown>) => ({ where: updateWhere }));
      const updateFn = vi.fn(() => ({ set: updateSet }));
      const module = makeAuthModule({ update: updateFn });

      const res = await module.rotateToken(
        "old-token" as never,
        "2026-01-01T00:00:00.000Z" as never,
      );

      expect(res.success).toBe(true);
      if (!res.success) throw new Error("expected success");
      expect(typeof res.data).toBe("string");

      expect(updateFn).toHaveBeenCalledWith(authSessions);
      expect(updateSet).toHaveBeenCalledTimes(1);
      const setArg = updateSet.mock.calls[0][0];
      // Only these two columns may differ — every other column (MFA proof,
      // device metadata, createdAt/updatedAt) carries over byte-identical.
      expect(Object.keys(setArg).sort()).toEqual(["_id", "expires"]);
      expect(setArg.expires).toBeInstanceOf(Date);
      expect(updateWhere).toHaveBeenCalledTimes(1);
    });

    it("reports failure when the source session no longer exists", async () => {
      const updateWhere = vi.fn().mockResolvedValue({ changes: 0 });
      const updateSet = vi.fn((_data: Record<string, unknown>) => ({ where: updateWhere }));
      const updateFn = vi.fn(() => ({ set: updateSet }));
      const module = makeAuthModule({ update: updateFn });

      const res = await module.rotateToken(
        "missing-token" as never,
        "2026-01-01T00:00:00.000Z" as never,
      );

      expect(res.success).toBe(false);
    });
  });

  describe("updateSessionExpiry", () => {
    it("uses UPDATE … RETURNING when the driver supports it", async () => {
      const returning = vi.fn().mockResolvedValue([{ _id: "sess", expires: 123, updatedAt: 456 }]);
      const updateWhere = vi.fn(() => ({ returning }));
      const updateSet = vi.fn((_data: Record<string, unknown>) => ({ where: updateWhere }));
      const updateFn = vi.fn(() => ({ set: updateSet }));
      const module = makeAuthModule({ update: updateFn }, { updateReturnsRows: true });

      const res = await module.updateSessionExpiry(
        "sess" as never,
        "2026-01-01T00:00:00.000Z" as never,
      );

      expect(res.success).toBe(true);
      expect(returning).toHaveBeenCalledTimes(1);
      const setArg = updateSet.mock.calls[0][0];
      expect(setArg.expires).toBeInstanceOf(Date);
      expect(setArg.updatedAt).toBeInstanceOf(Date);
    });

    it("falls back to UPDATE + re-read when RETURNING is unsupported", async () => {
      const selectLimit = vi.fn().mockResolvedValue([{ _id: "sess", expires: 123 }]);
      const selectWhere = vi.fn(() => ({ limit: selectLimit }));
      const selectFrom = vi.fn(() => ({ where: selectWhere }));
      const selectFn = vi.fn(() => ({ from: selectFrom }));
      const updateWhere = vi.fn().mockResolvedValue(undefined);
      const updateSet = vi.fn((_data: Record<string, unknown>) => ({ where: updateWhere }));
      const updateFn = vi.fn(() => ({ set: updateSet }));
      const module = makeAuthModule({ update: updateFn, select: selectFn });

      const res = await module.updateSessionExpiry(
        "sess" as never,
        "2026-01-01T00:00:00.000Z" as never,
      );

      expect(res.success).toBe(true);
      expect(updateFn).toHaveBeenCalledTimes(1);
      expect(selectFn).toHaveBeenCalledTimes(1);
    });
  });

  describe("getSessionTokenData", () => {
    it("projects expires, user_id and persisted session AMR columns", async () => {
      const selectLimit = vi.fn().mockResolvedValue([
        {
          expires: 123,
          user_id: "u1",
          amr: '["pwd","mfa"]',
          mfaVerifiedAt: "2026-12-01T10:00:00.000Z",
        },
      ]);
      const selectWhere = vi.fn(() => ({ limit: selectLimit }));
      const selectFrom = vi.fn(() => ({ where: selectWhere }));
      const selectFn = vi.fn((_selection: Record<string, unknown>) => ({ from: selectFrom }));
      const module = makeAuthModule({ select: selectFn });

      const res = await module.getSessionTokenData("sess" as never);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error("expected success");
      const selection = selectFn.mock.calls[0][0];
      expect(Object.keys(selection).sort()).toEqual(["amr", "expires", "mfaVerifiedAt", "user_id"]);
      expect(res.data?.user_id).toBe("u1");
      expect(res.data?.amr).toEqual(["pwd", "mfa"]);
      expect(res.data?.mfaVerifiedAt).toBe("2026-12-01T10:00:00.000Z");
    });

    it("omits AMR fields for legacy rows that never recorded them", async () => {
      const selectLimit = vi.fn().mockResolvedValue([{ expires: 123, user_id: "u1" }]);
      const selectWhere = vi.fn(() => ({ limit: selectLimit }));
      const selectFrom = vi.fn(() => ({ where: selectWhere }));
      const selectFn = vi.fn((_selection: Record<string, unknown>) => ({ from: selectFrom }));
      const module = makeAuthModule({ select: selectFn });

      const res = await module.getSessionTokenData("sess-legacy" as never);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error("expected success");
      expect(res.data).not.toHaveProperty("amr");
      expect(res.data).not.toHaveProperty("mfaVerifiedAt");
    });

    it("returns null when no session matches", async () => {
      const selectLimit = vi.fn().mockResolvedValue([]);
      const selectWhere = vi.fn(() => ({ limit: selectLimit }));
      const selectFrom = vi.fn(() => ({ where: selectWhere }));
      const selectFn = vi.fn((_selection: Record<string, unknown>) => ({ from: selectFrom }));
      const module = makeAuthModule({ select: selectFn });

      const res = await module.getSessionTokenData("missing" as never);

      expect(res.success).toBe(true);
      if (!res.success) throw new Error("expected success");
      expect(res.data).toBeNull();
    });
  });

  describe("deleteExpiredSessions", () => {
    it("returns the real affected-row count", async () => {
      const deleteWhere = vi.fn().mockResolvedValue({ changes: 5 });
      const deleteFn = vi.fn(() => ({ where: deleteWhere }));
      const module = makeAuthModule({ delete: deleteFn });

      const res = await module.deleteExpiredSessions();

      expect(res.success).toBe(true);
      if (!res.success) throw new Error("expected success");
      expect(res.data).toBe(5);
      expect(deleteWhere).toHaveBeenCalledTimes(1);
    });
  });

  describe("deleteSession tenant isolation", () => {
    function makeDeleteModule() {
      const where = vi.fn().mockResolvedValue(undefined);
      const deleteFn = vi.fn(() => ({ where }));
      const module = makeAuthModule({ delete: deleteFn });
      return { module, deleteFn };
    }

    it("scopes the delete by tenant when the caller supplies tenantId", async () => {
      const { module, deleteFn } = makeDeleteModule();

      await module.deleteSession("sess-1" as never, { tenantId: "tenant-a" as never });

      expect(deleteFn).toHaveBeenCalledWith(authSessions);
      expect(applyTenantFilter).toHaveBeenCalledTimes(1);
      expect(applyTenantFilter).toHaveBeenCalledWith(
        expect.any(Array),
        authSessions.tenantId,
        expect.objectContaining({ tenantId: "tenant-a" }),
      );
    });

    it("does not scope by tenant on the tenant-less logout path", async () => {
      const { module, deleteFn } = makeDeleteModule();

      await module.deleteSession("sess-1" as never);

      expect(deleteFn).toHaveBeenCalledWith(authSessions);
      expect(applyTenantFilter).not.toHaveBeenCalled();
    });
  });

  describe("validateSession raw path tenant isolation", () => {
    it("binds a non-null tenantId into the raw SQL tenant predicate", async () => {
      const rawExecute = vi.fn(async (_sql: string, _params?: unknown[]) => [] as unknown[]);
      const module = makeRawAuthModule(rawExecute);

      await module.validateSession("sess-a" as never, { tenantId: "tenant-b" as never });

      expect(rawExecute).toHaveBeenCalledTimes(1);
      const [sql, params = []] = rawExecute.mock.calls[0];
      expect(sql).toContain("u.tenantId = ?");
      expect(params[2]).toBe("tenant-b");
    });

    it("emits an IS NULL predicate (no bind) for a null tenantId", async () => {
      const rawExecute = vi.fn(async (_sql: string, _params?: unknown[]) => [] as unknown[]);
      const module = makeRawAuthModule(rawExecute);

      await module.validateSession("sess-a" as never, { tenantId: null as never });

      const [sql, params = []] = rawExecute.mock.calls[0];
      expect(sql).toContain("u.tenantId IS NULL");
      // SQLite binds [sessionId, Date.now()] and no tenant value for IS NULL.
      expect(params).toHaveLength(2);
    });

    it("keeps the unscoped query when no tenant is supplied", async () => {
      const rawExecute = vi.fn(async (_sql: string, _params?: unknown[]) => [] as unknown[]);
      const module = makeRawAuthModule(rawExecute);

      await module.validateSession("sess-a" as never);

      const [sql] = rawExecute.mock.calls[0];
      // The SELECT list always carries the `u.tenantId` column; the tenant
      // *predicate* is what must be absent on the unscoped path.
      expect(sql).not.toContain("AND u.tenantId");
    });
  });
});
