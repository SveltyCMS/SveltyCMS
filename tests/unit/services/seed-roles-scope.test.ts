/**
 * @file tests/unit/services/seed-roles-scope.test.ts
 * @description Tenant/system scope regression tests for `seedRoles`.
 *
 * Features:
 * - global/default role seed (tenantId null) uses branded system scope
 * - preserves caller transaction/extra options on the system scope path
 * - real tenantId keeps tenant-scoped options instead of a system bypass
 */

import { describe, expect, it, vi } from "vitest";
import { seedRoles } from "@src/services/setup/seed";
import { isSystemTenantScope } from "@src/databases/system-tenant-scope";
import type { BaseQueryOptions, DatabaseAdapter } from "@src/databases/db-interface";

function createAuthAdapter() {
  const getAllRoles = vi.fn(async () => []);
  const createRole = vi.fn(async (role: Record<string, unknown>) => ({
    success: true,
    data: role,
  }));
  const adapter = {
    auth: { getAllRoles, createRole },
  } as unknown as DatabaseAdapter;
  return { adapter, getAllRoles, createRole };
}

describe("seedRoles scope", () => {
  it("uses a branded seed system scope and preserves transaction options when tenantId is null", async () => {
    const { adapter, getAllRoles, createRole } = createAuthAdapter();
    const transaction = { id: "tx-roles" };

    await seedRoles(adapter, null, { transaction, includeDeleted: true });

    expect(getAllRoles).toHaveBeenCalled();
    const [firstOptions] = getAllRoles.mock.calls[0] as unknown as [BaseQueryOptions];
    expect(firstOptions).toMatchObject({ transaction, includeDeleted: true });
    expect(firstOptions.tenantId).toBeUndefined();
    expect(isSystemTenantScope(firstOptions.systemScope)).toBe(true);
    expect(firstOptions.systemScope).toMatchObject({ kind: "system", reason: "seed" });

    expect(createRole).toHaveBeenCalled();
    for (const [role, options] of createRole.mock.calls as unknown as Array<
      [Record<string, unknown>, BaseQueryOptions]
    >) {
      expect(isSystemTenantScope(options.systemScope)).toBe(true);
      expect(options.transaction).toBe(transaction);
      expect(role.tenantId).toBeUndefined();
    }
  });

  it("keeps real tenant seeds tenant-scoped without a system bypass", async () => {
    const { adapter, getAllRoles, createRole } = createAuthAdapter();
    const transaction = { id: "tx-tenant-roles" };

    await seedRoles(adapter, "tenant-a", { transaction });

    expect(getAllRoles).toHaveBeenCalled();
    const [firstOptions] = getAllRoles.mock.calls[0] as unknown as [BaseQueryOptions];
    expect(firstOptions.tenantId).toBe("tenant-a");
    expect(firstOptions.transaction).toBe(transaction);
    expect(firstOptions.systemScope).toBeUndefined();

    expect(createRole).toHaveBeenCalled();
    for (const [role, options] of createRole.mock.calls as unknown as Array<
      [Record<string, unknown>, BaseQueryOptions]
    >) {
      expect(options.tenantId).toBe("tenant-a");
      expect(options.systemScope).toBeUndefined();
      expect(role.tenantId).toBe("tenant-a");
    }
  });
});
