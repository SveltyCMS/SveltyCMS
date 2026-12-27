/**
 * @file tests/unit/databases/relational-system-themes.test.ts
 * @description Unit coverage for the SQL system module theme writers:
 * `themes.ensure` / `themes.install` accept BaseQueryOptions, assert tenant
 * context in multi-tenant mode, tenant-scope the lookup and stamp tenantId.
 *
 * Features:
 * - ensure() rejects without tenant context when MULTI_TENANT is on
 * - ensure() returns the existing tenant row without inserting
 * - ensure() falls back to install() with the tenantId stamped from options
 * - install() stamps options.tenantId when the payload carries none
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CasingCache } from "drizzle-orm/casing";
import { RelationalSystemModule } from "@src/databases/core/relational-system";
import { themes } from "@src/databases/sqlite/schema";
import type { DatabaseId, Theme } from "@src/databases/db-interface";

const { multiTenantState } = vi.hoisted(() => ({ multiTenantState: { enabled: false } }));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return {
    ...actual,
    isMultiTenantEnabled: vi.fn(() => multiTenantState.enabled),
  };
});

interface InsertCall {
  rows: Record<string, unknown>;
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

function createHarness() {
  const inserts: InsertCall[] = [];
  const selectConditions: unknown[] = [];
  let selectRows: Array<Record<string, unknown>> = [];

  let insertedRows: Array<Record<string, unknown>> = [];

  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((cond: unknown) => {
          selectConditions.push(cond);
          const rows = insertedRows.length > 0 ? insertedRows : selectRows;
          const promise = Promise.resolve(rows);
          return Object.assign(promise, {
            limit: vi.fn(() => Promise.resolve(rows)),
          });
        }),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((rows: Record<string, unknown>) => {
        inserts.push({ rows });
        insertedRows = [
          {
            ...rows,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ];
        return { onConflictDoUpdate: vi.fn(async () => undefined) };
      }),
    })),
    update: vi.fn(() => {
      const builder = {
        set: vi.fn(() => builder),
        where: vi.fn(() => builder),
        returning: vi.fn(async () => []),
      };
      return builder;
    }),
  };

  const adapter = {
    type: "sqlite",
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

  const module = new RelationalSystemModule(adapter as never, { themes });
  return {
    module,
    inserts,
    selectConditions,
    setSelectRows: (rows: Array<Record<string, unknown>>) => {
      selectRows = rows;
    },
  };
}

const TENANT = "tenant-relational-themes" as DatabaseId;

function makeThemeCreate() {
  return {
    name: "Default",
    path: "default",
    config: { assetsPath: "/assets", tailwindConfigPath: "/tailwind" },
    isDefault: true,
    isActive: true,
  };
}

function makeRow(): Record<string, unknown> {
  return {
    _id: "theme-1",
    name: "Default",
    path: "default",
    config: { assetsPath: "/assets", tailwindConfigPath: "/tailwind" },
    isDefault: true,
    isActive: true,
    tenantId: TENANT,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("RelationalSystemModule themes tenant scoping", () => {
  beforeEach(() => {
    multiTenantState.enabled = true;
  });
  afterEach(() => {
    multiTenantState.enabled = false;
  });

  it("ensure() rejects without tenant context in multi-tenant mode", async () => {
    const { module } = createHarness();
    await expect(module.themes.ensure(makeThemeCreate())).rejects.toThrow(
      /without tenant context/i,
    );
  });

  it("ensure() returns the existing tenant-scoped row without inserting", async () => {
    const { module, inserts, selectConditions, setSelectRows } = createHarness();
    setSelectRows([makeRow()]);

    const result = (await module.themes.ensure(makeThemeCreate(), { tenantId: TENANT })) as Theme;

    expect(result._id).toBe("theme-1");
    expect(inserts).toHaveLength(0);
    const rendered = renderCondition(selectConditions[0]);
    expect(rendered.sql).toContain("tenantId");
    expect(rendered.params).toContain(TENANT);
  });

  it("ensure() falls back to install() and stamps tenantId from options", async () => {
    const { module, inserts, setSelectRows } = createHarness();
    setSelectRows([]);

    const ensured = (await module.themes.ensure(makeThemeCreate(), { tenantId: TENANT })) as Theme;

    expect(inserts).toHaveLength(1);
    expect(inserts[0].rows.tenantId).toBe(TENANT);
    // The install fallback must be awaited: a dropped await returns undefined.
    expect(ensured).toMatchObject({ name: "Default", tenantId: TENANT });
  });

  it("install() uses the payload tenantId when present, else options.tenantId", async () => {
    const { module, inserts, setSelectRows } = createHarness();
    setSelectRows([]);

    await module.themes.install(
      { ...makeThemeCreate(), tenantId: "payload-tenant" as DatabaseId },
      { tenantId: TENANT },
    );

    expect(inserts[0].rows.tenantId).toBe("payload-tenant");
  });

  it("install() rejects without tenant context in multi-tenant mode", async () => {
    const { module } = createHarness();
    await expect(module.themes.install(makeThemeCreate())).rejects.toThrow(
      /without tenant context/i,
    );
  });
});
