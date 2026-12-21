/**
 * @file tests/unit/graphql/locale-argument.test.ts
 * @description Regression tests for the GraphQL collection `locale`/`skip` args.
 *
 * The resolver used to ignore any requested language and always returned both
 * languages merged as `{ en, de }`. `locale` now collapses translated fields to
 * the requested language (`de-DE` → `de`); omitting it keeps the merged shape.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("$app/environment", () => ({
  browser: false,
  dev: true,
  building: false,
}));

vi.mock("@utils/tenant", () => ({
  isValidTenantId: vi.fn(() => true),
  getTenantIdFromHostname: vi.fn(() => "test-tenant"),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn(() => true),
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => {
    if (key === "MULTI_TENANT") return true;
    if (key === "USE_REDIS") return false;
    return undefined;
  }),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    initialize: vi.fn(),
    getCollections: vi
      .fn()
      .mockResolvedValue([{ _id: "test1", name: "TestCollection", fields: [] }]),
    getCollectionStats: vi.fn().mockReturnValue({ fieldCount: 0 }),
    getContentVersion: vi.fn().mockReturnValue("v1"),
  },
}));

vi.mock("@src/services/core/widget-registry-service", () => ({
  widgetRegistryService: {
    initialize: vi.fn(async () => {}),
    getAllWidgets: vi.fn(async () => new Map()),
  },
}));

vi.mock("@api/collections/modify-request", () => ({
  modifyRequest: vi.fn(),
}));

import {
  collectionsResolvers,
  createCleanTypeName,
  registerCollections,
} from "@src/routes/api/graphql/resolvers/collections";

function makeContext(find: ReturnType<typeof vi.fn>) {
  return {
    user: {
      _id: "user1",
      email: "test@test.com",
      roleIds: [],
      tenantId: "tenant-A",
      isRegistered: true,
      emailVerified: true,
      isAdmin: true,
    },
    tenantId: "tenant-A",
    bypassTenantIsolation: false,
    cms: { collections: { find } },
  };
}

function makeAdapter() {
  return {
    ensureCollections: vi.fn(),
    queryBuilder: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnThis(),
      paginate: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue({ success: true, data: [] }),
    }),
  } as any;
}

async function getListResolver() {
  const find = vi.fn().mockResolvedValue({ success: true, data: [] });
  const resolvers = await collectionsResolvers(makeAdapter(), null, "tenant-A");
  const cleanTypeName = createCleanTypeName({ _id: "test1", name: "TestCollection" });
  const resolverFn = resolvers.Query[cleanTypeName] as Function;
  return { find, resolverFn };
}

describe("GraphQL collection locale argument", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exposes locale and skip in the registered query field signature", async () => {
    const registered = await registerCollections("tenant-A");
    const cleanTypeName = createCleanTypeName({ _id: "test1", name: "TestCollection" });
    const queryField = registered.queryFields.find((f) => f.startsWith(`${cleanTypeName}(`));

    expect(queryField).toBeDefined();
    expect(queryField).toContain("locale: String");
    expect(queryField).toContain("skip: Int");
  });

  it("passes the requested locale as `language` to the SDK find call", async () => {
    const { find, resolverFn } = await getListResolver();

    await resolverFn({}, { locale: "de-DE", limit: 10 }, makeContext(find));

    const options = find.mock.calls[0]?.[1];
    expect(options?.language).toBe("de");
    expect(options?.limit).toBe(10);
  });

  it("omits `language` when locale is not supplied (keeps merged {en,de} output)", async () => {
    const { find, resolverFn } = await getListResolver();

    await resolverFn({}, { limit: 5 }, makeContext(find));

    const options = find.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty("language");
  });

  it("maps the skip argument to offset and lets it win over page arithmetic", async () => {
    const { find, resolverFn } = await getListResolver();

    await resolverFn({}, { limit: 10, page: 2, skip: 30 }, makeContext(find));
    expect(find.mock.calls[0]?.[1]?.offset).toBe(30);

    await resolverFn({}, { limit: 10, page: 3 }, makeContext(find));
    expect(find.mock.calls[1]?.[1]?.offset).toBe(20);
  });
});
