/**
 * @file tests/unit/databases/postgresql-clear-recycle.test.ts
 * @description Regression pins for two PostgreSQL CI failures:
 *
 * 1. `isMissingTableError` must unwrap drizzle-orm/postgres-js' DrizzleQueryError
 *    (SQLSTATE 42P01 lives on `.cause`), otherwise auto-provision and
 *    empty-result fallbacks never fire and dynamic tables such as
 *    `collection_migration_ledger` / `collection_content_sync_channels` fail.
 * 2. `clearDatabase()` recycles the pool; the old pool's `onclose` probe must not
 *    mark a healthy adapter disconnected mid-swap. The swap is flagged as an
 *    intentional disconnect and cleared once the replacement pool answers.
 *
 * ### Features:
 * - cause-chain SQLSTATE detection (with message fallback)
 * - pool recycle sets/clears the intentional-disconnect guard
 * - plain non-missing errors stay false
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  newSql: undefined as unknown,
  postgresCalls: [] as unknown[][],
}));

vi.mock("postgres", () => {
  const factory = vi.fn((...args: unknown[]) => {
    h.postgresCalls.push(args);
    return h.newSql;
  });
  return { default: factory };
});

vi.mock("drizzle-orm/postgres-js", () => ({
  drizzle: vi.fn(() => ({})),
}));

import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";

beforeEach(() => {
  h.newSql = undefined;
  h.postgresCalls = [];
});

describe("PostgreSQL isMissingTableError cause unwrapping", () => {
  const adapter = new PostgreSQLAdapter();
  const isMissing = (err: unknown) =>
    (adapter as unknown as { isMissingTableError(e: unknown): boolean }).isMissingTableError(err);

  it("detects a top-level SQLSTATE 42P01", () => {
    expect(isMissing({ code: "42P01" })).toBe(true);
  });

  it("detects 42P01 wrapped in drizzle's DrizzleQueryError cause chain", () => {
    const pgError = Object.assign(
      new Error('relation "collection_migration_ledger" does not exist'),
      {
        code: "42P01",
      },
    );
    const drizzleError = new Error("Failed query: insert into collection_migration_ledger ...", {
      cause: pgError,
    });
    expect(isMissing(drizzleError)).toBe(true);
  });

  it("falls back to the PostgreSQL relation-does-not-exist message without a code", () => {
    expect(
      isMissing({ message: 'relation "collection_content_sync_channels" does not exist' }),
    ).toBe(true);
  });

  it("returns false for unrelated errors", () => {
    expect(isMissing(null)).toBe(false);
    expect(isMissing({ code: "23505", message: "duplicate key value" })).toBe(false);
    expect(isMissing(new Error("connection refused"))).toBe(false);
    expect(isMissing({ code: "42P01", message: "" })).toBe(true);
  });
});

describe("PostgreSQL clearDatabase pool recycle guard", () => {
  it("flags the pool swap as intentional and clears the flag after the new pool answers", async () => {
    const adapter = new PostgreSQLAdapter();
    let flagDuringEnd: boolean | undefined;

    const oldSql: any = (_strings: TemplateStringsArray) => [
      { table_name: "auth_users" },
      { table_name: "collection_posts" },
    ];
    oldSql.begin = async (fn: (tx: any) => Promise<void>) => {
      await fn({ unsafe: vi.fn(async () => []) });
    };
    oldSql.end = vi.fn(async () => {
      flagDuringEnd = (adapter as any).__intentionalDisconnect__;
    });

    const newSql: any = vi.fn(async (_strings: TemplateStringsArray) => [{ ok: 1 }]);
    h.newSql = newSql;

    (adapter as any).sql = oldSql;
    (adapter as any).connected = true;
    (adapter as any)._rawConnectionConfig = {
      finalConnection: "postgres://user:pass@127.0.0.1:5432/db",
      options: { max: 5 },
    };

    const result = await adapter.clearDatabase();

    expect(result.success).toBe(true);
    // The old pool's onclose probe must observe the guard while the swap runs.
    expect(oldSql.end).toHaveBeenCalledWith({ timeout: 5 });
    expect(flagDuringEnd).toBe(true);
    // Flag is cleared once the replacement pool answered SELECT 1.
    expect((adapter as any).__intentionalDisconnect__).toBe(false);
    expect(h.postgresCalls).toHaveLength(1);
    expect((adapter as any).sql).toBe(newSql);
    expect((adapter as any).connected).toBe(true);
  });

  it("clears the guard even when the replacement pool fails to answer", async () => {
    const adapter = new PostgreSQLAdapter();
    const oldSql: any = (_strings: TemplateStringsArray) => [{ table_name: "auth_users" }];
    oldSql.begin = async (fn: (tx: any) => Promise<void>) => {
      await fn({ unsafe: vi.fn(async () => []) });
    };
    oldSql.end = vi.fn(async () => {});

    const failingNewSql: any = vi.fn(async () => {
      throw new Error("connection refused");
    });
    h.newSql = failingNewSql;

    (adapter as any).sql = oldSql;
    (adapter as any).connected = true;
    (adapter as any)._rawConnectionConfig = {
      finalConnection: "postgres://user:pass@127.0.0.1:5432/db",
      options: {},
    };

    const result = await adapter.clearDatabase();
    expect(result.success).toBe(false);
    expect((adapter as any).__intentionalDisconnect__).toBe(false);
  });
});
