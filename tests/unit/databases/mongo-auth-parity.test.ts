/**
 * @file tests/unit/databases/mongo-auth-parity.test.ts
 * @description MongoDB auth parity regressions without a live database:
 * - `MongoAuthModule.getAllUsers(options, dbOptions)` forwards `dbOptions`
 *   (tenantId and branded systemScope) and honors `options.filter` / paging
 *   through the user adapter's query.
 * - `TokenAdapter.consumeToken` rejects a wrong `type` without consuming,
 *   keeps type isolation, and claims single-use tokens atomically once.
 *
 * Features:
 * - Fake Mongoose query model records the executed filter, sort, limit, skip
 * - MULTI_TENANT systemScope forwarding is proven by safeQuery's fail-closed gate
 * - In-memory token model mirrors `findOneAndDelete` conditional semantics
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MongoAuthModule } from "@src/databases/mongodb/auth-module";
import { TokenAdapter } from "@src/databases/mongodb/auth-module";
import { getPrivateEnv, setPrivateEnv, type AppPrivateConfig } from "@src/databases/config-state";
import {
  withSystemScope,
  hasTenantBypass,
  isSystemTenantScope,
} from "@src/databases/system-tenant-scope";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";
import { resetMultiTenantCache } from "@utils/tenant-isolation.server";
import type {
  BaseQueryOptions,
  DatabaseId,
  ISODateString,
  PaginationOptions,
} from "@src/databases/db-interface";

type Row = Record<string, unknown>;

interface FakeUserQueryHarness {
  model: {
    find: ReturnType<typeof vi.fn>;
    countDocuments: ReturnType<typeof vi.fn>;
  };
  queryFilters: Row[];
  countFilters: Row[];
  sortSpy: ReturnType<typeof vi.fn>;
  limitSpy: ReturnType<typeof vi.fn>;
  skipSpy: ReturnType<typeof vi.fn>;
  execSpy: ReturnType<typeof vi.fn>;
}

function makeUserQueryHarness(docs: Row[]): FakeUserQueryHarness {
  const queryFilters: Row[] = [];
  const countFilters: Row[] = [];
  const chain: Row = {};
  const sortSpy = vi.fn(() => chain);
  const limitSpy = vi.fn(() => chain);
  const skipSpy = vi.fn(() => chain);
  const execSpy = vi.fn(async () => docs);
  chain.sort = sortSpy;
  chain.limit = limitSpy;
  chain.skip = skipSpy;
  chain.lean = vi.fn(() => chain);
  chain.exec = execSpy;

  const find = vi.fn((filter: Row) => {
    queryFilters.push(filter);
    return chain;
  });
  const countDocuments = vi.fn(async (filter: Row) => {
    countFilters.push(filter);
    return docs.length;
  });

  return {
    model: { find, countDocuments },
    queryFilters,
    countFilters,
    sortSpy,
    limitSpy,
    skipSpy,
    execSpy,
  };
}

function makeAuthModule(userModel: unknown): MongoAuthModule {
  const connection = {
    models: {
      auth_users: userModel,
      auth_sessions: {},
      auth_tokens: {},
      auth_api_keys: {},
    },
    model: vi.fn(),
  };
  const adapter = { connection, capabilities: { supportsTransactions: false } };
  return new MongoAuthModule(adapter as never);
}

let previousPrivateEnv: AppPrivateConfig | null = null;
let previousGlobalPrivateEnv: unknown;

function setMultiTenant(enabled: boolean): void {
  const host = globalThis as { __privateEnv?: unknown };
  host.__privateEnv = { MULTI_TENANT: enabled };
  setPrivateEnv({ MULTI_TENANT: enabled } as unknown as AppPrivateConfig);
  resetSafeQueryCache();
  resetMultiTenantCache();
}

beforeEach(() => {
  previousPrivateEnv = getPrivateEnv();
  previousGlobalPrivateEnv = (globalThis as { __privateEnv?: unknown }).__privateEnv;
  setMultiTenant(false);
});

afterEach(() => {
  (globalThis as { __privateEnv?: unknown }).__privateEnv = previousGlobalPrivateEnv;
  setPrivateEnv(previousPrivateEnv);
  resetSafeQueryCache();
  resetMultiTenantCache();
});

describe("MongoAuthModule.getAllUsers parity", () => {
  const DOCS: Row[] = [
    {
      _id: "u1",
      email: "editor@example.test",
      role: "editor",
      tenantId: "tenant-a",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    {
      _id: "u2",
      email: "author@example.test",
      role: "author",
      tenantId: "tenant-a",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    },
  ];

  it("forwards dbOptions tenantId and applies options.filter, sort and paging to the query", async () => {
    const harness = makeUserQueryHarness(DOCS);
    const authModule = makeAuthModule(harness.model);
    await authModule.setupAuthModels();

    const filter = { role: "editor", email: { $regex: "needle", $options: "i" } };
    const options: PaginationOptions = {
      filter,
      sortField: "updatedAt",
      sortDirection: "desc",
      pageSize: 10,
      page: 2,
    };
    const dbOptions: BaseQueryOptions = { tenantId: "tenant-a" as DatabaseId };

    const result = await authModule.getAllUsers(options, dbOptions);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.message);
    expect(result.data).toHaveLength(2);
    expect(result.data[0]).toMatchObject({
      _id: "u1",
      email: "editor@example.test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(result.meta).toEqual({ total: 2 });

    const expectedFilter = { ...filter, tenantId: "tenant-a" };
    expect(harness.queryFilters).toEqual([expectedFilter]);
    expect(harness.countFilters).toEqual([expectedFilter]);
    expect(harness.sortSpy).toHaveBeenCalledWith({ updatedAt: -1 });
    expect(harness.limitSpy).toHaveBeenCalledWith(10);
    expect(harness.skipSpy).toHaveBeenCalledWith(10);
    expect(harness.execSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit tenant filter when dbOptions has no tenant decision", async () => {
    const harness = makeUserQueryHarness(DOCS);
    const authModule = makeAuthModule(harness.model);
    await authModule.setupAuthModels();

    const result = await authModule.getAllUsers({
      filter: { tenantId: "tenant-b", role: "author" },
    });

    expect(result.success).toBe(true);
    expect(harness.queryFilters).toEqual([{ tenantId: "tenant-b", role: "author" }]);
    expect(harness.queryFilters[0]).not.toHaveProperty("isDeleted");
  });

  it("forwards a branded systemScope through dbOptions under MULTI_TENANT", async () => {
    setMultiTenant(true);

    const harness = makeUserQueryHarness(DOCS);
    const authModule = makeAuthModule(harness.model);
    await authModule.setupAuthModels();

    const systemScope = withSystemScope("plugin");
    expect(isSystemTenantScope(systemScope.systemScope)).toBe(true);
    expect(hasTenantBypass(systemScope)).toBe(true);

    const allowed = await authModule.getAllUsers(
      { filter: { role: "editor" } },
      systemScope as BaseQueryOptions,
    );
    expect(allowed.success).toBe(true);
    expect(harness.queryFilters).toEqual([{ role: "editor" }]);

    // Without the forwarded scope the same query fails closed with TENANT_CONTEXT_MISSING.
    const denied = await authModule.getAllUsers({ filter: { role: "editor" } }, {});
    expect(denied.success).toBe(false);
    if (denied.success) throw new Error("expected safeQuery to fail closed");
    expect(denied.error.code).toBe("GET_ALL_USERS_ERROR");
    expect(String(denied.error.details)).toContain("Security Violation");
  });
});

interface TokenRow extends Row {
  _id: string;
  token: string;
  user_id: string;
  email: string;
  type: string;
  expires: string;
  tenantId?: string | null;
  blocked?: boolean;
}

function makeTokenHarness() {
  const rows = new Map<string, TokenRow>();
  const claimFilters: Row[] = [];

  const conditionMatches = (value: unknown, condition: unknown): boolean => {
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      const ops = condition as Row;
      if ("$gt" in ops) {
        const left = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
        const right =
          ops.$gt instanceof Date ? ops.$gt.getTime() : new Date(String(ops.$gt)).getTime();
        if (!(left > right)) return false;
      }
      if ("$ne" in ops && value === ops.$ne) return false;
      if ("$in" in ops && Array.isArray(ops.$in) && !ops.$in.includes(value)) return false;
      return true;
    }
    return value === condition;
  };

  const matches = (row: Row, filter: Row): boolean => {
    for (const [key, condition] of Object.entries(filter)) {
      if (key === "$and" && Array.isArray(condition)) {
        if (
          !condition.every((sub) =>
            sub && typeof sub === "object" ? matches(row, sub as Row) : false,
          )
        ) {
          return false;
        }
        continue;
      }
      if (!conditionMatches(row[key], condition)) return false;
    }
    return true;
  };

  const findRow = (filter: Row): TokenRow | null =>
    [...rows.values()].find((row) => matches(row, filter)) ?? null;

  const findOne = vi.fn((filter: Row) => ({
    lean: async () => findRow(filter),
  }));

  const findOneAndDelete = vi.fn((filter: Row) => {
    claimFilters.push(filter);
    return {
      lean: async () => {
        const row = findRow(filter);
        if (!row) return null;
        rows.delete(row._id);
        return row;
      },
    };
  });

  class FakeTokenModel {
    [key: string]: unknown;

    constructor(data: Row) {
      Object.assign(this, data);
    }

    async save(): Promise<void> {
      const row = { ...(this as unknown as Row) } as TokenRow;
      rows.set(String(row._id), row);
    }

    static findOne = findOne;
    static findOneAndDelete = findOneAndDelete;
  }

  const adapter = new TokenAdapter();
  adapter.setModel({
    models: { auth_tokens: FakeTokenModel },
    model: vi.fn(),
  } as never);

  return { adapter, rows, findOne, findOneAndDelete, claimFilters };
}

function futureIso(offsetMs = 10 * 60_000): ISODateString {
  return new Date(Date.now() + offsetMs).toISOString() as ISODateString;
}

async function issueToken(
  adapter: TokenAdapter,
  type: string,
  userId = "user-1" as DatabaseId,
): Promise<string> {
  const result = await adapter.createToken({
    user_id: userId,
    email: "owner@example.test",
    expires: futureIso(),
    type,
    tenantId: null,
  });
  expect(result.success).toBe(true);
  if (!result.success) throw new Error(result.message);
  return result.data;
}

describe("Mongo TokenAdapter.consumeToken parity", () => {
  it("rejects a wrong type without consuming and leaves the token redeemable by its owner", async () => {
    const harness = makeTokenHarness();
    const userId = "user-1" as DatabaseId;
    const token = await issueToken(harness.adapter, "magic_link", userId);

    const wrongType = await harness.adapter.consumeToken(token, userId, "password_reset");
    expect(wrongType).toMatchObject({ success: false, error: { code: "TOKEN_NOT_FOUND" } });
    expect(harness.rows.size).toBe(1);
    expect(harness.claimFilters.length).toBeGreaterThan(0);
    for (const filter of harness.claimFilters) {
      expect(filter.type).toBe("password_reset");
    }

    // The wrong-type attempt never deleted or altered the row.
    const stillValid = await harness.adapter.validateToken(token, userId, "magic_link");
    expect(stillValid).toMatchObject({ success: true, data: { success: true } });

    const correct = await harness.adapter.consumeToken(token, userId, "magic_link");
    expect(correct.success).toBe(true);
    expect(harness.rows.size).toBe(0);
  });

  it("claims a single-use token atomically once under concurrent claims", async () => {
    const harness = makeTokenHarness();
    const userId = "user-1" as DatabaseId;
    const token = await issueToken(harness.adapter, "password_reset", userId);

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        harness.adapter.consumeToken(token, userId, "password_reset"),
      ),
    );

    const winners = results.filter((result) => result.success);
    const losers = results.filter((result) => !result.success);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);
    for (const loser of losers) {
      expect(loser.success).toBe(false);
      if (!loser.success) expect(loser.error.code).toBe("TOKEN_NOT_FOUND");
    }
    expect(harness.rows.size).toBe(0);

    const replay = await harness.adapter.consumeToken(token, userId, "password_reset");
    expect(replay).toMatchObject({ success: false, error: { code: "TOKEN_NOT_FOUND" } });
  });

  it("rejects a claim with the wrong user id without consuming", async () => {
    const harness = makeTokenHarness();
    const ownerId = "user-1" as DatabaseId;
    const intruderId = "user-2" as DatabaseId;
    const token = await issueToken(harness.adapter, "magic_link", ownerId);

    const wrongUser = await harness.adapter.consumeToken(token, intruderId, "magic_link");
    expect(wrongUser).toMatchObject({ success: false, error: { code: "TOKEN_NOT_FOUND" } });
    expect(harness.rows.size).toBe(1);

    const owner = await harness.adapter.consumeToken(token, ownerId, "magic_link");
    expect(owner.success).toBe(true);
  });
});
