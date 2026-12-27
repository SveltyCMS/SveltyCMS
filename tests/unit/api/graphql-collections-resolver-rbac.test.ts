/**
 * @file tests/unit/api/graphql-collections-resolver-rbac.test.ts
 * @description Dynamic GraphQL collection registration: inverse relation
 * loaders receive the related collection's permission matrix, and the
 * `allCollections` query enforces the `collections:read` / `collection:read`
 * RBAC gate.
 *
 * Features:
 * - Inverse relation resolvers forward `{ otherCollection.permissions }` to `createInverseLoader`
 * - `allCollections` requires authentication and a collections read permission
 * - `allCollections` succeeds for a direct `collection:read` grant
 *
 * Boundaries mocked: content system and widget registry.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(async () => undefined),
  getCollections: vi.fn(),
  createInverseLoader: vi.fn(),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    initialize: mocks.initialize,
    getCollections: mocks.getCollections,
  },
}));

vi.mock("@src/services/core/widget-registry-service", () => ({
  widgetRegistryService: {
    initialize: vi.fn(async () => {}),
    getAllWidgets: vi.fn(async () => new Map()),
  },
}));

vi.mock("@src/services/setup/preset-collections.server", () => ({
  isMockScanCollection: () => false,
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn(() => false),
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => undefined),
  getPublicSettingSync: vi.fn(() => undefined),
  loadSettingsCache: vi.fn(async () => ({ public: {}, private: {} })),
}));

import { registerCollections } from "@src/routes/api/graphql/resolvers/collections";

type ResolverFn = (parent: unknown, args: unknown, context: unknown) => Promise<unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCollections.mockResolvedValue([]);
});

describe("GraphQL collection inverse relation loader permissions", () => {
  it("forwards the related collection's permissions to createInverseLoader", async () => {
    const relationField = {
      label: "Author",
      db_fieldName: "author",
      widget: "Relation",
      collection: "Authors",
    };
    const postsCollection = {
      _id: "posts",
      name: "Posts",
      fields: [relationField],
      permissions: { editor: { view: true } },
    };
    const authorsCollection = { _id: "authors", name: "Authors", fields: [] };
    mocks.getCollections.mockResolvedValue([postsCollection, authorsCollection]);

    const registered = await registerCollections("tenant-relations");
    const inverseResolver = registered.resolvers.Authors.Posts as unknown as ResolverFn;
    expect(inverseResolver).toBeTypeOf("function");

    const load = vi.fn().mockResolvedValue([{ _id: "p-1", author: "a-1" }]);
    mocks.createInverseLoader.mockReturnValue({ load });

    const rows = await inverseResolver(
      { _id: "a-1" },
      {},
      { loaders: { createInverseLoader: mocks.createInverseLoader } },
    );

    expect(mocks.createInverseLoader).toHaveBeenCalledWith(
      "Posts",
      "author",
      postsCollection.permissions,
    );
    expect(load).toHaveBeenCalledWith("a-1");
    expect(rows).toEqual([{ _id: "p-1", author: "a-1" }]);
  });
});

describe("GraphQL allCollections RBAC", () => {
  it("rejects anonymous, unauthorized, and allows a collection:read grant", async () => {
    mocks.getCollections.mockResolvedValue([{ _id: "pages", name: "Pages", fields: [] }]);
    const registered = await registerCollections("tenant-allcol");
    const allCollections = registered.resolvers.Query.allCollections as unknown as ResolverFn;

    await expect(
      allCollections({}, {}, { user: null, roles: [], tenantId: "tenant-allcol" }),
    ).rejects.toThrow("Authentication required");

    const deniedUser = {
      _id: "viewer-deny-1",
      email: "viewer@test.dev",
      isAdmin: false,
      role: "viewer",
      permissions: [],
      tenantId: "tenant-allcol",
    };
    await expect(
      allCollections({}, {}, { user: deniedUser, roles: [], tenantId: "tenant-allcol" }),
    ).rejects.toThrow("Forbidden: collections:read permission required");

    const allowedUser = {
      _id: "reader-allow-1",
      email: "reader@test.dev",
      isAdmin: false,
      role: "reader",
      permissions: ["collection:read"],
      tenantId: "tenant-allcol",
    };
    const rows = await allCollections(
      {},
      {},
      { user: allowedUser, roles: [], tenantId: "tenant-allcol" },
    );

    expect(rows).toEqual([
      expect.objectContaining({ _id: "pages", name: "Pages", slug: "Pages", fieldCount: 0 }),
    ]);
  });
});
