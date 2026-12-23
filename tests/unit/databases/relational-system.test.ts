/**
 * @file tests/unit/databases/relational-system.test.ts
 * @description Regression tests for the SQL system module:
 * - preference JSON encoding differs between native-JSON engines and SQLite
 * - job claims use UPDATE ... RETURNING on non-MariaDB engines
 * - preferences get/getMany/getByCategory/set/delete/deleteMany/clear add the
 *   `scope` predicate and scope user rows by `userId` (multi-user isolation)
 */

import { describe, expect, it, vi } from "vitest";
import { CasingCache } from "drizzle-orm/casing";
import { RelationalSystemModule } from "@src/databases/core/relational-system";
import { systemPreferences, sveltyJobs } from "@src/databases/sqlite/schema";
import type { DatabaseId } from "@src/databases/db-interface";

interface InsertCall {
  rows: Array<Record<string, unknown>>;
}

interface UpdateCall {
  set: Record<string, unknown>;
  where: unknown;
}

/** Renders a Drizzle `SQL` condition into `{ sql, params }` for assertions. */
function renderCondition(cond: unknown): { sql: string; params: unknown[] } {
  const anyCond = cond as {
    toQuery?: (config: {
      casing: CasingCache;
      escapeName: (name: string) => string;
      escapeParam: (num: number, value: unknown) => string;
      escapeString: (str: string) => string;
    }) => { sql: unknown; params?: unknown[] };
  };
  if (cond && typeof anyCond.toQuery === "function") {
    try {
      const rendered = anyCond.toQuery({
        casing: new CasingCache(),
        escapeName: (name: string) => `"${name}"`,
        escapeParam: () => "$p",
        escapeString: (str: string) => `'${str}'`,
      });
      return { sql: String(rendered.sql), params: rendered.params ?? [] };
    } catch {
      // fall through to a best-effort string
    }
  }
  return { sql: String(cond), params: [] };
}

function createHarness(type: string) {
  const inserts: InsertCall[] = [];
  const updates: UpdateCall[] = [];
  const selectConditions: unknown[] = [];
  const deleteConditions: unknown[] = [];
  const returning = vi.fn(async () => [{ _id: "job-1", status: "processing" }]);

  let selectRows: Array<Record<string, unknown>> = [];

  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((cond: unknown) => {
          selectConditions.push(cond);
          // `get`/`set` chain a `.limit(1)` after `.where(...)`; `getMany`/
          // `getByCategory` await the `.where(...)` result directly. A thenable
          // carrying a `.limit` method satisfies both call shapes.
          const promise = Promise.resolve(selectRows);
          return Object.assign(promise, {
            limit: vi.fn(() => Promise.resolve(selectRows)),
          });
        }),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((rows: Array<Record<string, unknown>>) => {
        inserts.push({ rows });
        return { onConflictDoUpdate: vi.fn(async () => undefined) };
      }),
    })),
    update: vi.fn(() => {
      let setValue: Record<string, unknown> = {};
      const builder = {
        set: vi.fn((values: Record<string, unknown>) => {
          setValue = values;
          return builder;
        }),
        where: vi.fn((cond: unknown) => {
          updates.push({ set: setValue, where: cond });
          return builder;
        }),
        returning,
      };
      return builder;
    }),
    delete: vi.fn(() => ({
      where: vi.fn((cond: unknown) => {
        deleteConditions.push(cond);
        return Promise.resolve(undefined);
      }),
    })),
  };

  const adapter = {
    type,
    db,
    wrap: async (fn: () => Promise<unknown>) => {
      try {
        return { success: true, data: await fn() };
      } catch (error) {
        return { success: false, message: String(error) };
      }
    },
    prepareValues: (_table: unknown, values: Record<string, unknown>) => values,
    getPhysicalSelection: () => ({ _id: 1 }),
    withWriteLock: async (fn: () => Promise<unknown>) => fn(),
  };

  const module = new RelationalSystemModule(adapter as never, { systemPreferences, sveltyJobs });
  return {
    module,
    inserts,
    updates,
    selectConditions,
    deleteConditions,
    returning,
    setSelectRows: (rows: Array<Record<string, unknown>>) => {
      selectRows = rows;
    },
  };
}

const TENANT = "tenant-relational-system" as DatabaseId;
const USER = "user-1" as DatabaseId;

describe("RelationalSystemModule preferences encoding", () => {
  it("stores object values verbatim on MariaDB/PostgreSQL and as JSON text on SQLite", async () => {
    const maria = createHarness("mariadb");
    await maria.module.preferences.setMany([{ key: "theme", value: { dark: true } }], {
      tenantId: TENANT,
    });
    expect(maria.inserts[0]?.rows[0]?.value).toEqual({ dark: true });

    const sqlite = createHarness("sqlite");
    await sqlite.module.preferences.setMany([{ key: "theme", value: { dark: true } }], {
      tenantId: TENANT,
    });
    expect(sqlite.inserts[0]?.rows[0]?.value).toBe(JSON.stringify({ dark: true }));
  });
});

describe("RelationalSystemModule jobs.update claim path", () => {
  it("uses UPDATE ... RETURNING on non-MariaDB engines", async () => {
    const { module, returning } = createHarness("sqlite");

    const result = await module.jobs.update(
      "job-1" as DatabaseId,
      { status: "processing" } as never,
      { tenantId: TENANT, filter: { status: "pending" } } as never,
    );

    expect(result.success).toBe(true);
    expect(returning).toHaveBeenCalledTimes(1);
    expect(result.success && result.data).toMatchObject({ _id: "job-1", status: "processing" });
  });
});

describe("RelationalSystemModule preferences.get scope filters", () => {
  it("filters system scope by scope + tenantId and decodes the row", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ _id: "p1", key: "theme", value: JSON.stringify("dark") }]);

    const result = await h.module.preferences.get("theme", { scope: "system", tenantId: TENANT });

    expect(result).toEqual({ success: true, data: "dark" });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"tenantId"');
    expect(cond.params).toContain("system");
    expect(cond.params).toContain(TENANT);
  });

  it("filters system scope with a null tenantId and returns null on a miss", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([]);

    const result = await h.module.preferences.get("theme", { scope: "system" });

    expect(result).toEqual({ success: true, data: null });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.sql).toMatch(/tenantId" is null/i);
  });

  it("filters user scope by scope + userId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ _id: "p1", key: "theme", value: JSON.stringify("dark") }]);

    const result = await h.module.preferences.get("theme", { scope: "user", userId: USER });

    expect(result).toEqual({ success: true, data: "dark" });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });
});

describe("RelationalSystemModule preferences.getMany scope filters", () => {
  it("returns {} for an empty key list without querying", async () => {
    const h = createHarness("sqlite");

    const result = await h.module.preferences.getMany([], { scope: "system" });

    expect(result).toEqual({ success: true, data: {} });
    expect(h.selectConditions).toHaveLength(0);
  });

  it("maps rows by key for system scope with tenantId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([
      { key: "a", value: JSON.stringify(1) },
      { key: "b", value: JSON.stringify(2) },
    ]);

    const result = await h.module.preferences.getMany(["a", "b"], {
      scope: "system",
      tenantId: TENANT,
    });

    expect(result).toEqual({ success: true, data: { a: 1, b: 2 } });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.params).toContain(TENANT);
  });

  it("maps rows by key for user scope with userId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ key: "a", value: JSON.stringify("x") }]);

    const result = await h.module.preferences.getMany(["a"], { scope: "user", userId: USER });

    expect(result).toEqual({ success: true, data: { a: "x" } });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });
});

describe("RelationalSystemModule preferences.getByCategory scope filters", () => {
  it("filters system scope by visibility + scope + tenantId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ key: "theme", value: JSON.stringify("dark") }]);

    const result = await h.module.preferences.getByCategory("appearance", {
      scope: "system",
      tenantId: TENANT,
    });

    expect(result).toEqual({ success: true, data: { theme: "dark" } });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.params).toContain(TENANT);
  });

  it("filters user scope by visibility + scope + userId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ key: "theme", value: JSON.stringify("dark") }]);

    const result = await h.module.preferences.getByCategory("appearance", {
      scope: "user",
      userId: USER,
    });

    expect(result).toEqual({ success: true, data: { theme: "dark" } });
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });
});

describe("RelationalSystemModule preferences.set scope-aware exists-check", () => {
  it("updates an existing system-scope row (tenantId) instead of inserting", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ _id: "existing" }]);

    const result = await h.module.preferences.set("theme", "dark", {
      scope: "system",
      tenantId: TENANT,
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(h.updates).toHaveLength(1);
    expect(h.inserts).toHaveLength(0);
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.params).toContain(TENANT);
  });

  it("inserts a missing system-scope row without tenantId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([]);

    const result = await h.module.preferences.set("theme", "dark", { scope: "system" });

    expect(result).toEqual({ success: true, data: undefined });
    expect(h.updates).toHaveLength(0);
    expect(h.inserts).toHaveLength(1);
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.sql).toMatch(/tenantId" is null/i);
  });

  it("scopes the exists-check by userId for user-scope rows (insert)", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([]);

    const result = await h.module.preferences.set("theme", "dark", {
      scope: "user",
      userId: USER,
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(h.inserts).toHaveLength(1);
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });

  it("scopes the exists-check by userId for user-scope rows (update)", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([{ _id: "existing" }]);

    const result = await h.module.preferences.set("theme", "dark", {
      scope: "user",
      userId: USER,
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(h.updates).toHaveLength(1);
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain(USER);
  });

  it("falls back to userId IS NULL for user scope without a userId", async () => {
    const h = createHarness("sqlite");
    h.setSelectRows([]);

    const result = await h.module.preferences.set("theme", "dark", { scope: "user" });

    expect(result).toEqual({ success: true, data: undefined });
    expect(h.inserts).toHaveLength(1);
    const cond = renderCondition(h.selectConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("user");
    expect(cond.sql).toMatch(/userId" is null/i);
  });
});

describe("RelationalSystemModule preferences.delete/deleteMany/clear scope filters", () => {
  it("delete filters system scope with tenantId", async () => {
    const h = createHarness("sqlite");
    const result = await h.module.preferences.delete("theme", {
      scope: "system",
      tenantId: TENANT,
    });
    expect(result).toEqual({ success: true, data: undefined });
    const cond = renderCondition(h.deleteConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.params).toContain(TENANT);
  });

  it("delete filters system scope without tenantId", async () => {
    const h = createHarness("sqlite");
    await h.module.preferences.delete("theme", { scope: "system" });
    const cond = renderCondition(h.deleteConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.params).toContain("system");
    expect(cond.sql).toMatch(/tenantId" is null/i);
  });

  it("delete filters user scope by userId", async () => {
    const h = createHarness("sqlite");
    await h.module.preferences.delete("theme", { scope: "user", userId: USER });
    const cond = renderCondition(h.deleteConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });

  it("deleteMany returns early for empty keys", async () => {
    const h = createHarness("sqlite");
    const result = await h.module.preferences.deleteMany([], { scope: "system" });
    expect(result).toEqual({ success: true, data: undefined });
    expect(h.deleteConditions).toHaveLength(0);
  });

  it("deleteMany filters system and user scopes", async () => {
    const h = createHarness("sqlite");
    await h.module.preferences.deleteMany(["a", "b"], { scope: "system", tenantId: TENANT });
    const sysCond = renderCondition(h.deleteConditions[0]);
    expect(sysCond.sql).toContain('"scope"');
    expect(sysCond.params).toContain("system");

    const h2 = createHarness("sqlite");
    await h2.module.preferences.deleteMany(["a", "b"], { scope: "user", userId: USER });
    const userCond = renderCondition(h2.deleteConditions[0]);
    expect(userCond.sql).toContain('"scope"');
    expect(userCond.sql).toContain('"userId"');
    expect(userCond.params).toContain("user");
  });

  it("clear filters system scope (with and without tenantId)", async () => {
    const h = createHarness("sqlite");
    await h.module.preferences.clear({ scope: "system", tenantId: TENANT });
    const withTenant = renderCondition(h.deleteConditions[0]);
    expect(withTenant.sql).toContain('"scope"');
    expect(withTenant.params).toContain("system");
    expect(withTenant.params).toContain(TENANT);

    const h2 = createHarness("sqlite");
    await h2.module.preferences.clear({ scope: "system" });
    const withoutTenant = renderCondition(h2.deleteConditions[0]);
    expect(withoutTenant.sql).toContain('"scope"');
    expect(withoutTenant.params).toContain("system");
    expect(withoutTenant.sql).toMatch(/tenantId" is null/i);
  });

  it("clear filters user scope by userId", async () => {
    const h = createHarness("sqlite");
    await h.module.preferences.clear({ scope: "user", userId: USER });
    const cond = renderCondition(h.deleteConditions[0]);
    expect(cond.sql).toContain('"scope"');
    expect(cond.sql).toContain('"userId"');
    expect(cond.params).toContain("user");
    expect(cond.params).toContain(USER);
  });
});
