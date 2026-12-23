/**
 * @file tests/unit/api/graphql-users-tenant.test.ts
 * @description Regression guard for the GraphQL `users` resolver tenant scope.
 *
 * Features:
 * - passes tenantId as both filter and dbOptions under MULTI_TENANT
 * - keeps single-tenant calls unscoped (no synthetic tenant predicate)
 * - fails closed through the adapter when MULTI_TENANT has no tenant context
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "@src/databases/auth/types";
import type { DatabaseAdapter } from "@src/databases/db-interface";

const mocks = vi.hoisted(() => ({
  multiTenant: { enabled: true },
}));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return {
    ...actual,
    isMultiTenantEnabled: () => mocks.multiTenant.enabled,
  };
});

const { userResolvers } = await import("@src/routes/api/graphql/resolvers/users");

const adminUser = {
  _id: "gql-admin-tenant",
  email: "admin@test.com",
  role: "admin",
  isAdmin: true,
  permissions: [],
} as unknown as User;

function createFakeAdapter() {
  const getAllUsers = vi.fn(async () => ({ success: true, data: [] }));
  const adapter = { auth: { getAllUsers } } as unknown as DatabaseAdapter;
  return { adapter, getAllUsers };
}

beforeEach(() => {
  mocks.multiTenant.enabled = true;
});

describe("GraphQL users resolver — tenant scope", () => {
  it("passes tenantId in filter and as the adapter dbOptions under MULTI_TENANT", async () => {
    const { adapter, getAllUsers } = createFakeAdapter();
    const resolver = userResolvers(adapter).users;

    await resolver(
      undefined,
      { pagination: { page: 2, limit: 5 } },
      { user: adminUser, tenantId: "tenant-a" },
    );

    expect(getAllUsers).toHaveBeenCalledWith(
      {
        filter: { tenantId: "tenant-a" },
        sort: { updatedAt: "desc" },
        offset: 5,
        limit: 5,
      },
      { tenantId: "tenant-a" },
    );
  });

  it("does not add a tenant filter or dbOptions when single-tenant mode is off", async () => {
    mocks.multiTenant.enabled = false;
    const { adapter, getAllUsers } = createFakeAdapter();
    const resolver = userResolvers(adapter).users;

    await resolver(
      undefined,
      { pagination: { page: 1, limit: 10 } },
      { user: adminUser, tenantId: "tenant-a" },
    );

    expect(getAllUsers).toHaveBeenCalledWith(
      {
        filter: {},
        sort: { updatedAt: "desc" },
        offset: 0,
        limit: 10,
      },
      undefined,
    );
  });

  it("scopes a global admin to the explicit global layer even with a request tenant", async () => {
    const { adapter, getAllUsers } = createFakeAdapter();
    const resolver = userResolvers(adapter).users;
    const globalAdmin = { ...adminUser, tenantId: null } as unknown as User;

    await resolver(
      undefined,
      { pagination: { page: 1, limit: 10 } },
      { user: globalAdmin, tenantId: "tenant-a" },
    );

    expect(getAllUsers).toHaveBeenCalledWith(
      {
        filter: {},
        sort: { updatedAt: "desc" },
        offset: 0,
        limit: 10,
      },
      { tenantId: null },
    );
  });

  it("leaves MULTI_TENANT without any tenant decision unscoped so the adapter fails closed", async () => {
    const { adapter, getAllUsers } = createFakeAdapter();
    const resolver = userResolvers(adapter).users;

    await resolver(undefined, { pagination: { page: 1, limit: 10 } }, { user: adminUser });

    expect(getAllUsers).toHaveBeenCalledWith(
      {
        filter: {},
        sort: { updatedAt: "desc" },
        offset: 0,
        limit: 10,
      },
      undefined,
    );
  });

  it("still enforces the user:read RBAC check before touching the adapter", async () => {
    const { adapter, getAllUsers } = createFakeAdapter();
    const resolver = userResolvers(adapter).users;
    const editor = {
      _id: "gql-editor-no-read",
      email: "editor@test.com",
      role: "editor",
      permissions: [],
    } as unknown as User;

    await expect(
      resolver(undefined, { pagination: { page: 1, limit: 10 } }, { user: editor }),
    ).rejects.toThrow("Forbidden: insufficient permissions");
    expect(getAllUsers).not.toHaveBeenCalled();
  });
});
