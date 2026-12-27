/**
 * @file tests/unit/api/graphql-endpoint-patch-coverage.test.ts
 * @description GraphQL endpoint hardening: fast-path permission/access-rule
 * planning, per-request loader construction with actor forwarding, and error
 * envelope handling (raw message in non-production, masked 5xx in production).
 *
 * Features:
 * - Collection fast path computes access rules/collection keys and forwards roles to the SDK
 * - `context.loaders` lazily calls `createLoaders` with the request user and roles
 * - Handler failures return the raw message outside production and a masked message in production
 *
 * Boundaries mocked: content system, collection/media/system/user resolvers,
 * loaders, response cache, pub-sub, SDK LocalCMS, schema store, and DB adapter.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const mocks = vi.hoisted(() => ({
  registerCollections: vi.fn(),
  collectionsResolvers: vi.fn(),
  createLoaders: vi.fn(),
  cmsFind: vi.fn(),
  capturedCtx: [] as unknown[],
  seenLoaders: [] as unknown[],
  peekReadySchema: vi.fn(),
  schemaCacheEntries: vi.fn(() => new Map()),
  getCollections: vi.fn(),
  responseCacheGet: vi.fn(),
  responseCacheSet: vi.fn(),
  contentSystem: {
    version: 1,
    isReloading: false,
    waitForReload: vi.fn(async () => undefined),
  },
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    ...mocks.contentSystem,
    getCollections: mocks.getCollections,
    getHealthStatus: vi.fn(() => ({})),
  },
}));

vi.mock("@src/routes/api/graphql/resolvers/collections", () => ({
  registerCollections: mocks.registerCollections,
  collectionsResolvers: mocks.collectionsResolvers,
  resolveAllCollections: vi.fn(async () => []),
  createCleanTypeName: (collection: { _id?: string; name?: unknown }) =>
    typeof collection.name === "string" ? collection.name : String(collection._id || "Collection"),
}));

vi.mock("@src/routes/api/graphql/resolvers/media", () => ({
  mediaTypeDefs: () => `
    type MediaImage { id: ID! }
    type MediaDocument { id: ID! }
    type MediaAudio { id: ID! }
    type MediaVideo { id: ID! }
    type MediaRemote { id: ID! }
    type MediaFolder { id: ID! }
  `,
  mediaResolvers: () => ({}),
}));

vi.mock("@src/routes/api/graphql/resolvers/system", () => ({
  systemTypeDefs: "type SystemStatus { ok: Boolean }",
  systemResolvers: { Query: {} },
}));

vi.mock("@src/routes/api/graphql/resolvers/users", () => ({
  userTypeDefs: () => "type User { id: ID! }",
  userResolvers: () => ({}),
}));

vi.mock("@src/routes/api/graphql/resolvers/seo", () => ({
  seoTypeDefs: "",
  seoResolvers: { Query: {} },
}));

vi.mock("@src/routes/api/graphql/resolvers/virtual-collections", () => ({
  virtualCollectionsTypeDefs: "",
  virtualCollectionsQueryFields: "",
  virtualCollectionsMutationFields: "",
  virtualCollectionsResolvers: () => ({}),
  virtualCollectionsMutationResolvers: () => ({}),
}));

vi.mock("@src/routes/api/graphql/resolvers/data-operations", () => ({
  dataOperationsTypeDefs: "scalar JSON",
  dataOperationsQueryFields: "",
  dataOperationsMutationFields: "",
  dataOperationsQueryResolvers: () => ({}),
  dataOperationsMutationResolvers: () => ({}),
  JSONScalar: {},
}));

vi.mock("@src/routes/api/graphql/loaders", () => ({
  createLoaders: mocks.createLoaders,
}));

vi.mock("@src/services/background/pub-sub", () => ({
  pubSub: { subscribe: vi.fn(), publish: vi.fn() },
}));

vi.mock("@src/services/cache/response-cache", () => ({
  responseCache: {
    get: mocks.responseCacheGet,
    set: mocks.responseCacheSet,
  },
  buildGraphQLResponseCacheKey: vi.fn(
    (query: string, _variables: unknown, _filter: string, user: unknown) =>
      `gql:${query}:${String(user ?? "anon")}`,
  ),
  generateContentEtag: vi.fn(() => '"mock-gql-etag"'),
  setGraphqlCollectionResolver: vi.fn(),
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class LocalCMSMock {
    db: unknown;
    collections = { find: mocks.cmsFind };
    constructor(db: unknown) {
      this.db = db;
    }
  },
}));

vi.mock("@src/services/sdk/namespaces/collections/schema-store", () => ({
  peekReadySchema: mocks.peekReadySchema,
  schemaCacheEntries: mocks.schemaCacheEntries,
  ensureSchemaHotFlags: (schema: unknown) => schema,
}));

vi.mock("@envelop/graphql-jit", () => ({
  useGraphQlJit: () => ({}),
}));

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => null,
  loadPrivateConfig: vi.fn().mockResolvedValue(null),
  setPrivateEnv: vi.fn(),
  clearPrivateConfigCache: vi.fn(),
  getTrustedProxies: () => [],
  getConfigStamp: () => 0,
}));

vi.mock("@src/databases/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/db")>();
  const dbAdapter = {
    crud: {},
    auth: {},
    media: {},
    system: {},
    collection: {},
  };
  return {
    ...actual,
    dbAdapter,
    getDbInitPromise: vi.fn().mockResolvedValue(undefined),
    getDb: vi.fn().mockReturnValue({
      ...dbAdapter,
      isConnected: () => true,
    }),
    isDbConnected: vi.fn().mockReturnValue(true),
    getAuth: vi.fn().mockReturnValue({}),
  };
});

vi.mock("@src/databases/auth/system-admin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/system-admin")>();
  return { ...actual, recordSystemAdminAudit: vi.fn(async () => {}) };
});

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn().mockReturnValue(null),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(false),
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => {
  const cacheService = {
    getSync: vi.fn(() => null),
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    getCollectionEpoch: vi.fn(() => 0),
    bumpCollectionEpoch: vi.fn(),
    invalidateCollection: vi.fn(async () => undefined),
    invalidatePattern: vi.fn(async () => undefined),
    isReady: vi.fn(() => true),
  };
  return { cacheService, default: cacheService };
});

import { POST } from "@src/routes/api/graphql/+server";

const EDITOR = { _id: "editor-1", email: "editor@test.dev", role: "editor", isAdmin: false };
const ADMIN = { _id: "admin-1", email: "admin@test.dev", role: "admin", isAdmin: true };

function makeAdapter() {
  return {
    id: "adapter",
    isConnected: () => true,
    crud: {},
    auth: {},
    media: {},
    system: {},
    collection: {},
  };
}

function makeGqlEvent(
  query: string,
  options: {
    tenantId: string;
    adapter: unknown;
    user?: Record<string, unknown>;
    roles?: unknown[];
    isAdmin?: boolean;
  },
): RequestEvent {
  const url = "http://localhost/api/graphql";
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": "en" },
    body: JSON.stringify({ query }),
  });
  return {
    url: new URL(url),
    request,
    locals: {
      user: options.user ?? EDITOR,
      roles: options.roles ?? [],
      tenantId: options.tenantId,
      dbAdapter: options.adapter,
      isAdmin: options.isAdmin ?? false,
    },
    cookies: { get: () => undefined, set: () => {}, delete: () => {} },
    getClientAddress: () => "127.0.0.1",
    setHeaders: () => {},
  } as unknown as RequestEvent;
}

function resetDefaults() {
  mocks.registerCollections.mockResolvedValue({
    typeDefs: "type Collection { id: ID! }",
    queryFields: ["collections: [Collection]"],
  });
  mocks.collectionsResolvers.mockResolvedValue({
    Query: {
      collections: async (_parent: unknown, _args: unknown, context: { loaders?: unknown }) => {
        mocks.capturedCtx.push(context);
        mocks.seenLoaders.push(context.loaders);
        return [{ id: "c1" }];
      },
    },
    Mutation: {},
  });
  mocks.createLoaders.mockReturnValue({ fakeLoader: true });
  mocks.cmsFind.mockResolvedValue({ success: true, data: [] });
  mocks.getCollections.mockReturnValue([]);
  mocks.peekReadySchema.mockReturnValue(undefined);
  mocks.schemaCacheEntries.mockReturnValue(new Map());
  mocks.responseCacheGet.mockReturnValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capturedCtx.length = 0;
  mocks.seenLoaders.length = 0;
  mocks.contentSystem.version = 1;
  mocks.contentSystem.isReloading = false;
  resetDefaults();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GraphQL collection fast-path access planning", () => {
  it("computes collection keys and forwards caller roles to the SDK find", async () => {
    const postsSchema = {
      _id: "posts",
      name: "Posts",
      fields: [],
      permissions: { editor: { view: true } },
    };
    mocks.getCollections.mockReturnValue([postsSchema]);
    const adapter = makeAdapter();
    const roles = [{ _id: "editor", name: "Editor", permissions: ["collections:read"] }];

    const response = await POST(
      makeGqlEvent("{ Posts { _id title } }", {
        tenantId: "tenant-fast",
        adapter,
        roles,
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { Posts: [] } });
    expect(mocks.cmsFind).toHaveBeenCalledWith(
      "posts",
      expect.objectContaining({ roles, skipAdminEnvelope: true, attachCollection: false }),
    );
    expect(mocks.createLoaders).not.toHaveBeenCalled();
  });
});

describe("GraphQL request context loaders", () => {
  it("lazily creates loaders with the request user and roles", async () => {
    mocks.collectionsResolvers.mockResolvedValueOnce({
      Query: {
        collections: async (_parent: unknown, _args: unknown, context: { loaders?: unknown }) => {
          mocks.capturedCtx.push(context);
          mocks.seenLoaders.push(context.loaders);
          return [{ id: "c1" }];
        },
      },
      Mutation: {},
    });
    const adapter = makeAdapter();
    const roles = [{ _id: "editor", name: "Editor" }];

    const response = await POST(
      makeGqlEvent("{ collections { id } }", {
        tenantId: "tenant-loaders",
        adapter,
        roles,
      }),
    );

    const body = await response.json();
    expect(body, JSON.stringify(body)).toEqual({ data: { collections: [{ id: "c1" }] } });
    expect(response.status).toBe(200);
    expect(mocks.seenLoaders[0]).toEqual({ fakeLoader: true });
    expect(mocks.createLoaders).toHaveBeenCalledWith(
      adapter,
      "tenant-loaders",
      expect.any(String),
      { user: EDITOR, roles },
    );
  });
});

describe("GraphQL request error envelopes", () => {
  it("returns the raw internal error message outside production", async () => {
    mocks.registerCollections.mockRejectedValueOnce(new Error("schema build boom"));
    const response = await POST(
      makeGqlEvent("{ collections { id } }", {
        tenantId: "tenant-error-raw",
        adapter: makeAdapter(),
        user: ADMIN,
        isAdmin: true,
      }),
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ errors: [{ message: "schema build boom" }] });
  });

  it("masks 5xx error messages in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    mocks.registerCollections.mockRejectedValueOnce(new Error("leaky internal detail"));

    const response = await POST(
      makeGqlEvent("{ collections { id } }", {
        tenantId: "tenant-error-prod",
        adapter: makeAdapter(),
        user: ADMIN,
        isAdmin: true,
      }),
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ errors: [{ message: "Internal Server Error" }] });
  });
});
