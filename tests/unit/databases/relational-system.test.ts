/**
 * @file tests/unit/databases/relational-system.test.ts
 * @description Regression tests for the SQL system module:
 * - preference JSON encoding differs between native-JSON engines and SQLite
 * - job claims use UPDATE ... RETURNING on non-MariaDB engines
 */

import { describe, expect, it, vi } from "vitest";
import { RelationalSystemModule } from "@src/databases/core/relational-system";
import { systemPreferences, sveltyJobs } from "@src/databases/sqlite/schema";
import type { DatabaseId } from "@src/databases/db-interface";

interface InsertCall {
  rows: Array<Record<string, unknown>>;
}

function createHarness(type: string) {
  const inserts: InsertCall[] = [];
  const returning = vi.fn(async () => [{ _id: "job-1", status: "processing" }]);
  const chain = {
    set: vi.fn(),
    where: vi.fn(),
    returning,
  };
  const db = {
    insert: vi.fn(() => ({
      values: (rows: Array<Record<string, unknown>>) => {
        inserts.push({ rows });
        return {
          onConflictDoUpdate: vi.fn(async () => undefined),
        };
      },
    })),
    update: vi.fn(() => {
      const builder = {
        set: vi.fn((values: Record<string, unknown>) => {
          chain.set.mockImplementation(() => values);
          return builder;
        }),
        where: vi.fn(() => {
          chain.where.mockImplementation(() => builder);
          return builder;
        }),
        returning,
      };
      return builder;
    }),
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
  };
  const module = new RelationalSystemModule(adapter as never, { systemPreferences, sveltyJobs });
  return { module, inserts, returning };
}

const TENANT = "tenant-relational-system" as DatabaseId;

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
