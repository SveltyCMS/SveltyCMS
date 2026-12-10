/**
 * @file tests/unit/databases/postgresql-adapter-param.test.ts
 * @description Unit tests for PostgreSQL adapter parameter binding contracts.
 */

import { describe, it, expect, vi } from "vitest";

describe("PostgreSQL Adapter Parameter Binding Contract", () => {
  it("binds undefined, Dates, strings, objects, and arrays cleanly without double-stringifying", async () => {
    const { bindPgParam } = await import("@src/databases/postgresql/update-templates");

    expect(bindPgParam(undefined, false)).toBe(null);
    expect(bindPgParam(undefined, true)).toBe(null);
    expect(bindPgParam(null, false)).toBe(null);
    expect(bindPgParam(null, true)).toBe(null);
    expect(bindPgParam("text", false)).toBe("text");
    expect(bindPgParam("dark", true)).toBe('"dark"');
    expect(bindPgParam(42, false)).toBe(42);
    expect(bindPgParam({ a: 1 }, false)).toBe('{"a":1}');
    expect(bindPgParam({ a: 1 }, true)).toBe('{"a":1}');

    const roleIds = ["editor", "reviewer"];
    const history = [{ fromState: "draft", toState: "review", userId: "u1", timestamp: 123 }];
    expect(bindPgParam(roleIds, true)).toBe('["editor","reviewer"]');
    expect(bindPgParam(JSON.stringify(roleIds), true)).toBe('["editor","reviewer"]');
    expect(bindPgParam(history, true)).toBe(JSON.stringify(history));
  });

  it("writes auth_users.roleIds and workflow_instances.history as native arrays (never double-stringified) on Drizzle write paths", async () => {
    const { RelationalAuthModule } = await import("@src/databases/core/relational-auth");
    const { PostgreSQLAdapter } = await import("@src/databases/postgresql/postgres-adapter");
    const pgSchema = await import("@src/databases/postgresql/schema");

    const capturedUserValues: Record<string, unknown>[] = [];
    const capturedUserUpdates: Record<string, unknown>[] = [];
    const userRow = {
      _id: "u1",
      email: "reviewer@example.com",
      role: "reviewer",
      roleIds: ["reviewer", "editor"],
      isAdmin: false,
      blocked: false,
      emailVerified: true,
      isRegistered: true,
      is2FAEnabled: false,
      failedAttempts: 0,
      tenantId: "t1",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };

    let userInserted = false;
    const fakeAuthDb = {
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          capturedUserValues.push(v);
          userInserted = true;
          return Promise.resolve();
        },
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          capturedUserUpdates.push(v);
          return { where: () => Promise.resolve() };
        },
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve(userInserted ? [userRow] : []),
          }),
        }),
      }),
    };

    const fakeAuthAdapter = {
      db: fakeAuthDb,
      type: "postgresql",
      persistTimestampsAsDate: false,
      getPhysicalSelection: () => undefined,
      wrap: async (fn: () => Promise<unknown>) => {
        try {
          return { success: true, data: await fn() };
        } catch (error) {
          return { success: false, error };
        }
      },
    };

    const authMod = new RelationalAuthModule(fakeAuthAdapter as never, pgSchema);
    await authMod.createUser({
      email: "reviewer@example.com",
      role: "reviewer",
      roleIds: ["reviewer", "editor"] as never,
      tenantId: "t1" as never,
    });
    await authMod.updateUserAttributes(
      "u1" as never,
      { roleIds: ["admin", "reviewer"] as never },
      { tenantId: "t1" as never, allowPrivilegeEscalation: true },
    );

    expect(Array.isArray(capturedUserValues[0]?.roleIds)).toBe(true);
    expect(capturedUserValues[0]?.roleIds).toEqual(["reviewer", "editor"]);
    expect(Array.isArray(capturedUserUpdates[0]?.roleIds)).toBe(true);
    expect(capturedUserUpdates[0]?.roleIds).toEqual(["admin", "reviewer"]);

    // Verify PostgreSQLAdapter.updateMany (used by workflowService.casInstanceWrite)
    // passes native array history to Drizzle .set() instead of pre-stringifying it.
    const capturedInstanceUpdates: Record<string, unknown>[] = [];
    const pgAdapter = new PostgreSQLAdapter();
    (pgAdapter as unknown as { connected: boolean }).connected = true;
    (pgAdapter as unknown as { _db: unknown })._db = {
      update: () => ({
        set: (v: Record<string, unknown>) => {
          capturedInstanceUpdates.push(v);
          return { where: () => Promise.resolve({ count: 1 }) };
        },
      }),
    };

    const historyEntry = {
      fromState: "draft",
      toState: "review",
      userId: "u1",
      timestamp: 1700000000000,
    };
    const updateRes = await pgAdapter.updateMany(
      "workflow_instances",
      { entryId: "e1", currentState: "draft" } as never,
      {
        currentState: "review",
        history: [historyEntry],
        updatedAt: "2026-01-01T00:00:00.000Z",
      } as never,
      { tenantId: "t1" as never },
    );

    expect(updateRes.success).toBe(true);
    expect(Array.isArray(capturedInstanceUpdates[0]?.history)).toBe(true);
    expect(capturedInstanceUpdates[0]?.history).toEqual([historyEntry]);
    expect(capturedInstanceUpdates[0]?.updatedAt).toBeInstanceOf(Date);
  });

  it("serializes JSONB array values with ::jsonb in insertMany fallback when rows omit optional columns", async () => {
    const { PostgreSQLAdapter } = await import("@src/databases/postgresql/postgres-adapter");
    const pgAdapter = new PostgreSQLAdapter();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const historyEntry = { fromState: "draft", toState: "review", userId: "u1", timestamp: 1 };

    (pgAdapter as unknown as { sql: unknown }).sql = {
      unsafe: vi.fn(async (sqlText: string, params: unknown[]) => {
        executed.push({ sql: sqlText, params });
        return [
          {
            _id: "w1",
            entryId: "e1",
            collectionId: "posts",
            currentState: "review",
            assigneeId: null,
            history: [historyEntry],
          },
          {
            _id: "w2",
            entryId: "e2",
            collectionId: "posts",
            currentState: "draft",
            assigneeId: "u2",
            history: [],
          },
        ];
      }),
    };

    const res = await pgAdapter.insertMany(
      "workflow_instances",
      [
        {
          _id: "w1",
          entryId: "e1",
          collectionId: "posts",
          currentState: "review",
          history: [historyEntry],
        },
        {
          _id: "w2",
          entryId: "e2",
          collectionId: "posts",
          currentState: "draft",
          assigneeId: "u2",
          history: [],
        },
      ] as never,
      { tenantId: "t1" as never },
    );

    expect(res.success).toBe(true);
    expect(executed).toHaveLength(1);
    expect(executed[0].sql).toContain("::jsonb");
    expect(executed[0].params).toContain(JSON.stringify([historyEntry]));
    expect(executed[0].params).toContain("[]");
  });

  it("resolves connection parameters including synchronous_commit and work_mem", async () => {
    const { pgConnectionParameters } = await import("@src/databases/postgresql/adapter-core");

    const origSync = process.env.PG_SYNCHRONOUS_COMMIT;
    const origWorkMem = process.env.PG_WORK_MEM;
    try {
      delete process.env.PG_SYNCHRONOUS_COMMIT;
      delete process.env.DATABASE_SYNCHRONOUS_COMMIT;
      delete process.env.POSTGRES_SYNCHRONOUS_COMMIT;
      delete process.env.PG_WORK_MEM;
      delete process.env.DATABASE_WORK_MEM;

      const defaults = pgConnectionParameters();
      expect(defaults.application_name).toBe("sveltycms");
      expect(defaults.statement_timeout).toBe(30000);
      expect(defaults.jit).toBe("off");
      expect(defaults.synchronous_commit).toBeUndefined();

      process.env.PG_SYNCHRONOUS_COMMIT = "off";
      process.env.PG_WORK_MEM = "64MB";
      process.env.PG_JIT = "on";

      const configured = pgConnectionParameters({ custom: "value" });
      expect(configured.application_name).toBe("sveltycms");
      expect(configured.synchronous_commit).toBe("off");
      expect(configured.work_mem).toBe("64MB");
      expect(configured.jit).toBe("on");
      expect(configured.custom).toBe("value");

      const overridden = pgConnectionParameters({ synchronous_commit: "local", jit: "off" });
      expect(overridden.synchronous_commit).toBe("local");
      expect(overridden.jit).toBe("off");
    } finally {
      if (origSync !== undefined) process.env.PG_SYNCHRONOUS_COMMIT = origSync;
      else delete process.env.PG_SYNCHRONOUS_COMMIT;
      if (origWorkMem !== undefined) process.env.PG_WORK_MEM = origWorkMem;
      else delete process.env.PG_WORK_MEM;
      delete process.env.PG_JIT;
    }
  });

  it("truncates index names over 63 characters safely with a deterministic hash", async () => {
    const { pgSafeIndexName } = await import("@src/databases/postgresql/adapter-core");

    const shortName = "collection_posts_tenant_status_updated_id";
    expect(shortName.length).toBeLessThanOrEqual(63);
    expect(pgSafeIndexName(shortName)).toBe(shortName);

    const longName =
      "collection_very_long_custom_collection_name_tenant_status_custom_published_date_id";
    expect(longName.length).toBeGreaterThan(63);
    const safe = pgSafeIndexName(longName);
    expect(safe.length).toBeLessThanOrEqual(63);
    expect(safe).toContain("_");
    // Guarantee idempotency
    expect(pgSafeIndexName(longName)).toBe(safe);
  });

  it("resolves update field projections to physical columns and drops blob-only names", async () => {
    const { PostgresAdapterCore } = await import("@src/databases/postgresql/adapter-core");

    // Minimal column catalog shape: getColumn resolves physical names only.
    const catalog = new Map<string, string>([
      ["_id", "_id"],
      ["count", "count"],
      ["status", "status"],
      ["updatedAt", "updatedAt"],
      ["data", "data"],
    ]);
    const getColumn = (_t: unknown, name: string) => {
      const phys = catalog.get(name);
      return phys !== undefined ? { name: phys } : undefined;
    };

    // Physical-only projection passes through (deduped, order preserved).
    expect(
      PostgresAdapterCore.resolveUpdateProjection(
        {},
        ["_id", "count", "updatedAt", "count"],
        getColumn,
      ),
    ).toEqual(["_id", "count", "updatedAt"]);

    // Dynamic blob fields (title lives inside `data`) are dropped.
    expect(
      PostgresAdapterCore.resolveUpdateProjection({}, ["_id", "title", "slug"], getColumn),
    ).toEqual(["_id"]);

    // A projection of only unresolvable names resolves empty → full `*` return.
    expect(PostgresAdapterCore.resolveUpdateProjection({}, ["title", "body"], getColumn)).toEqual(
      [],
    );
  });
});
