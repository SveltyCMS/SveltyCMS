/**
 * @file tests/unit/graphql/graphql-server.test.ts
 * @description Unit tests for the GraphQL endpoint module (+server.ts) and its security gates.
 *
 * Covers schema caching & tenant resolution, security validation rules,
 * resolver context construction, dispatcher auth/CSRF gates, and subscription
 * auth guards. Real `graphql-yoga` / `graphql` / `./rules` are exercised; only
 * boundaries (content system, response cache, pub-sub, resolvers, DB adapter)
 * are mocked.
 *
 * ### Features:
 * - adapter unscoping → stable schema cache keys across per-request wrappers
 * - tenant isolation + LRU eviction (MAX_TENANT_SCHEMA_CACHE = 32)
 * - promise purge on schema build failure (self-healing)
 * - parse-time query cost, depth (8), alias (15), introspection rules
 * - APQ (Automatic Persisted Queries) hash validation and tenant isolation
 * - pubSub + loaders injected into resolver context
 * - dispatcher rejects unauthenticated GraphQL POST (401)
 * - CSRF cross-origin 403, same-origin fast path, double-submit token, API-key exemption
 * - subscription resolvers require context.user (source guard)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import {
  buildSchema,
  getIntrospectionQuery,
  NoSchemaIntrospectionCustomRule,
  parse,
  validate,
} from "graphql";
import { createDepthLimitRule, createMaxAliasesRule } from "@src/routes/api/graphql/rules";
import { isGraphqlReadOperation } from "@src/utils/hook-utils";
import { createMockUser } from "../utils/mock-factories";
import { invokeGraphql } from "../utils/mock-event";

// ---------------------------------------------------------------------------
// Hoisted mocks (vi.mock factories are invoked before module body execution)
// ---------------------------------------------------------------------------
const {
  mockContentSystem,
  mockAnalyzeQueryCost,
  mockResponseCache,
  mockPubSub,
  registerCollections,
  collectionsResolvers,
  capturedContexts,
  apqStore,
  mockCacheService,
} = vi.hoisted(() => {
  const capturedContexts: any[] = [];
  const apqStore = new Map<string, string>();
  const keyFor = (key: string, tenantId?: string | null) =>
    `tenant:${tenantId || "default"}:${key}`;
  const mockCacheService = {
    getSync: vi.fn(
      (key: string, tenantId?: string | null) => apqStore.get(keyFor(key, tenantId)) ?? null,
    ),
    get: vi.fn(
      async (key: string, tenantId?: string | null) => apqStore.get(keyFor(key, tenantId)) ?? null,
    ),
    set: vi.fn(async (key: string, value: string, _ttl?: number, tenantId?: string | null) => {
      apqStore.set(keyFor(key, tenantId), value);
    }),
    delete: vi.fn(async (key: string, tenantId?: string | null) => {
      apqStore.delete(keyFor(key, tenantId));
    }),
    getCollectionEpoch: vi.fn(() => 0),
    bumpCollectionEpoch: vi.fn(),
    invalidateCollection: vi.fn(async () => {}),
    invalidatePattern: vi.fn(async () => {}),
    isReady: vi.fn(() => true),
  };

  const mockContentSystem = {
    version: 1,
    isReloading: false,
    waitForReload: vi.fn().mockResolvedValue(undefined),
  };

  const mockAnalyzeQueryCost = vi.fn().mockReturnValue({ allowed: true, cost: 50 });

  const mockResponseCache = {
    get: vi.fn(),
    set: vi.fn(),
  };

  const mockPubSub = {
    subscribe: vi.fn(),
    publish: vi.fn(),
  };

  const registerCollections = vi.fn().mockResolvedValue({
    typeDefs: "type Collection { id: ID! }",
    queryFields: ["collections: [Collection]"],
  });

  const collectionsResolvers = vi.fn().mockResolvedValue({
    Query: {
      collections: (_: unknown, __: unknown, ctx: any) => {
        capturedContexts.push(ctx);
        return [{ id: "c1" }];
      },
    },
    Mutation: {},
  });

  return {
    mockContentSystem,
    mockAnalyzeQueryCost,
    mockResponseCache,
    mockPubSub,
    registerCollections,
    collectionsResolvers,
    capturedContexts,
    apqStore,
    mockCacheService,
  };
});

const { mockEvaluateSystemAdmin, mockRecordSystemAdminAudit } = vi.hoisted(() => ({
  mockEvaluateSystemAdmin: vi.fn(),
  mockRecordSystemAdminAudit: vi.fn(async () => {}),
}));

// ---------------------------------------------------------------------------
// Module Mocks (boundaries only — DB, services, content system)
// ---------------------------------------------------------------------------
vi.mock("@src/content/index.server", () => ({
  contentSystem: mockContentSystem,
}));

vi.mock("@src/routes/api/graphql/cost-analyzer", async () => {
  const { parse } = await import("graphql");
  return {
    analyzeQueryCost: mockAnalyzeQueryCost,
    formatCostError: (cost: number, limit: number) => `Query cost ${cost} exceeds limit ${limit}`,
    getOrParseDocument: (query: string) => parse(query, { noLocation: true }),
    matchCollectionQuery: () => null,
  };
});

vi.mock("@src/services/cache/response-cache", () => ({
  responseCache: mockResponseCache,
  buildGraphQLResponseCacheKey: vi.fn(
    (q: string, v: unknown, f: string, u: unknown) => `cache:${q}:${JSON.stringify(v)}:${f}:${u}`,
  ),
  generateContentEtag: vi.fn(() => '"mock-etag"'),
  setGraphqlCollectionResolver: vi.fn(),
}));

vi.mock("@src/services/background/pub-sub", () => ({
  pubSub: mockPubSub,
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: mockCacheService,
  default: mockCacheService,
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class LocalCMS {
    db: unknown;
    constructor(db: unknown) {
      this.db = db;
    }
  },
}));

vi.mock("@src/routes/api/graphql/resolvers/collections", () => ({
  registerCollections,
  collectionsResolvers,
  createCleanTypeName: (c: { _id?: string; name?: unknown }) =>
    typeof c.name === "string" ? c.name : String(c._id || "Collection"),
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
  userTypeDefs: () => "type User { id: ID! me: User }",
  userResolvers: () => ({}),
}));

vi.mock("@src/routes/api/graphql/resolvers/seo", () => ({
  seoTypeDefs: "type SEO { title: String }",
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
  createLoaders: vi.fn().mockReturnValue({}),
}));

vi.mock("@src/databases/auth/permissions", () => ({
  registerPermission: vi.fn(),
}));

// The nested graphql-jit copy (CJS) compiles schema types from a different
// graphql realm than the vite-processed ESM build — a unit-test artifact, not a
// runtime issue. These tests cover caching/security/context, not JIT execution.
vi.mock("@envelop/graphql-jit", () => ({
  useGraphQlJit: () => ({}),
}));

// Dispatcher-level GraphQL security tests (auth/CSRF gate) need a stubbed DB
// and config boundary so the catch-all route never touches live state.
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
  mockEvaluateSystemAdmin.mockImplementation((user, roles) =>
    actual.evaluateSystemAdmin(user, roles),
  );
  return {
    ...actual,
    evaluateSystemAdmin: mockEvaluateSystemAdmin,
    recordSystemAdminAudit: mockRecordSystemAdminAudit,
  };
});

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn().mockReturnValue(null),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(false),
  resetMultiTenantCache: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Subject under test (imports real graphql-yoga, graphql, ./rules, error-handling)
// ---------------------------------------------------------------------------
import { _getYogaApp, _refreshSchema, POST as graphqlPost } from "@src/routes/api/graphql/+server";
import { BoundedJITCache } from "@src/routes/api/graphql/jit-cache";
import { getDb } from "@src/databases/db";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function createMockDbAdapter(tenantId?: string, rootAdapter?: any) {
  const root = rootAdapter || { id: "root-db-instance" };
  return {
    id: `adapter-${tenantId || "default"}`,
    boundTenantId: tenantId,
    unscoped: () => root,
  };
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------
describe("GraphQL Server Endpoint", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.clearAllMocks();
    mockContentSystem.version = 1;
    mockAnalyzeQueryCost.mockReturnValue({ allowed: true, cost: 50 });
    capturedContexts.length = 0;
    apqStore.clear();
    delete process.env.BLOCK_GRAPHQL_INTROSPECTION;
  });

  afterEach(() => {
    delete process.env.BLOCK_GRAPHQL_INTROSPECTION;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  // =========================================================================
  // 1. Schema Caching & Tenant Resolution
  // =========================================================================
  describe("Schema Caching & Tenant Resolution (_getYogaApp)", () => {
    it("returns the same Yoga instance for repeated calls on the same adapter + tenant", async () => {
      const adapter = createMockDbAdapter("tenant-1");

      // NOTE: _getYogaApp is async, so the two CALLS return distinct wrapper
      // promises — the cached promise is shared underneath. Compare the resolved
      // instances, which is the meaningful identity assertion.
      const app1 = await _getYogaApp(adapter, "tenant-1");
      const app2 = await _getYogaApp(adapter, "tenant-1");

      expect(app1).toBe(app2);
    });

    it("unwraps proxy/scoped adapters to the root instance so per-request wrappers share the cache", async () => {
      const rootDb = { instanceId: "shared-postgres-pool" };

      // Two distinct wrapper objects representing two separate HTTP requests
      const request1Adapter = {
        boundTenantId: "tenant-a",
        unscoped: () => ({ unscoped: () => rootDb }),
      };
      const request2Adapter = {
        boundTenantId: "tenant-a",
        unscoped: () => rootDb,
      };

      const app1 = await _getYogaApp(request1Adapter, "tenant-a");
      const app2 = await _getYogaApp(request2Adapter, "tenant-a");

      expect(app1).toBe(app2);
    });

    it("creates isolated Yoga instances for different tenants on the same root adapter", async () => {
      const rootDb = { instanceId: "shared-postgres-pool" };
      const adapterTenantA = { boundTenantId: "tenant-a", unscoped: () => rootDb };
      const adapterTenantB = { boundTenantId: "tenant-b", unscoped: () => rootDb };

      const appA = await _getYogaApp(adapterTenantA, "tenant-a");
      const appB = await _getYogaApp(adapterTenantB, "tenant-b");

      expect(appA).not.toBe(appB);
    });

    it("invalidates the cache when contentSystem.version changes", async () => {
      const adapter = createMockDbAdapter("tenant-1");

      const appVersion1 = await _getYogaApp(adapter, "tenant-1");

      // Bump content version (e.g. dynamic schema or collection modified)
      mockContentSystem.version = 2;

      const appVersion2 = await _getYogaApp(adapter, "tenant-1");

      expect(appVersion1).not.toBe(appVersion2);
    });

    it("invalidates the schema cache when _refreshSchema is explicitly invoked", async () => {
      const adapter = createMockDbAdapter("tenant-1");

      const initialApp = await _getYogaApp(adapter, "tenant-1");
      const refreshedApp = await _refreshSchema(adapter, "tenant-1");

      expect(initialApp).not.toBe(refreshedApp);
    });

    it("evicts the oldest tenant entry when MAX_TENANT_SCHEMA_CACHE (32) is exceeded", async () => {
      const rootDb = { instanceId: "lru-test-db" };

      // Fill cache to max capacity (32 tenants)
      for (let i = 0; i < 32; i++) {
        const adapter = { boundTenantId: `tenant-${i}`, unscoped: () => rootDb };
        await _getYogaApp(adapter, `tenant-${i}`);
      }

      // tenant-0 is still cached
      const tenant0Adapter = { boundTenantId: "tenant-0", unscoped: () => rootDb };
      const tenant0AppBefore = await _getYogaApp(tenant0Adapter, "tenant-0");

      // 33rd tenant forces eviction of the oldest (tenant-0)
      const adapter33 = { boundTenantId: "tenant-32", unscoped: () => rootDb };
      await _getYogaApp(adapter33, "tenant-32");

      // tenant-0 must be rebuilt as a brand-new instance
      const tenant0AppAfter = await _getYogaApp(tenant0Adapter, "tenant-0");
      expect(tenant0AppBefore).not.toBe(tenant0AppAfter);
    });

    it("purges the rejected promise from the cache so the next attempt rebuilds", async () => {
      registerCollections.mockRejectedValueOnce(new Error("Database connection dropped"));

      const adapter = createMockDbAdapter("failing-tenant");

      await expect(_getYogaApp(adapter, "failing-tenant")).rejects.toThrow(
        "Database connection dropped",
      );

      // Subsequent attempt should retry the build instead of reusing the rejection
      await expect(_getYogaApp(adapter, "failing-tenant")).resolves.toBeDefined();
    });
  });

  // =========================================================================
  // 2. Security Rules & Query Validation
  // =========================================================================
  describe("Security & Validation Rules", () => {
    it("rejects over-budget queries at parse time", async () => {
      mockAnalyzeQueryCost.mockReturnValue({ allowed: false, cost: 1550 });

      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ me { id } }" }),
      });

      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.errors).toBeDefined();
      expect(body.errors[0].message).toContain("Query cost 1550 exceeds limit 1000");
    });

    it("blocks schema introspection unconditionally in production mode", async () => {
      delete process.env.BLOCK_GRAPHQL_INTROSPECTION;
      process.env.NODE_ENV = "production";
      expect(process.env.BLOCK_GRAPHQL_INTROSPECTION).toBeUndefined();

      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      for (const query of [
        `query Introspect { __schema { types { name } } }`,
        `query IntrospectType { __type(name: "Query") { name } }`,
      ]) {
        const response = await yogaApp.fetch("http://localhost/api/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query }),
        });

        const body = await response.json();
        expect(body.data).toBeUndefined();
        expect(body.errors).toBeDefined();
        expect(body.errors[0].message).toMatch(/GraphQL introspection has been disabled/i);
      }
    });

    it("blocks schema introspection when BLOCK_GRAPHQL_INTROSPECTION is set", async () => {
      process.env.BLOCK_GRAPHQL_INTROSPECTION = "true";

      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `query Introspect { __schema { queryType { name } } }`,
        }),
      });

      const body = await response.json();
      expect(body.errors).toBeDefined();
      expect(body.errors[0].message).toMatch(/GraphQL introspection has been disabled/i);
    });

    it("enforces the depth limit (max 8)", async () => {
      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      // 10 nested levels — exceeds the depth limit of 8 (built programmatically
      // to avoid unbalanced-brace mistakes in a literal query string)
      let deepQuery = "query Deep { ";
      for (let i = 0; i < 10; i++) deepQuery += "me { ";
      deepQuery += "id";
      for (let i = 0; i < 10; i++) deepQuery += " }";
      deepQuery += " }";

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: deepQuery }),
      });

      const body = await response.json();
      expect(body.errors).toBeDefined();
      expect(body.errors.some((e: any) => /exceeds maximum allowed depth/i.test(e.message))).toBe(
        true,
      );
    });

    it("allows nesting up to the configured depth limit (8)", async () => {
      const adapter = createMockDbAdapter("tenant-depth-7");
      const yogaApp = await _getYogaApp(adapter, "tenant-depth-7");

      let depth7Query = "query Depth7 { ";
      for (let i = 0; i < 7; i++) depth7Query += "me { ";
      depth7Query += "id";
      for (let i = 0; i < 7; i++) depth7Query += " }";
      depth7Query += " }";

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: depth7Query }),
      });

      const body = await response.json();
      expect(
        (body.errors ?? []).some((e: any) => /exceeds maximum allowed depth/i.test(e.message)),
      ).toBe(false);
    });

    it("accepts GraphiQL's full introspection query in non-production", async () => {
      const adapter = createMockDbAdapter("tenant-graphiql");
      const yogaApp = await _getYogaApp(adapter, "tenant-graphiql");

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: getIntrospectionQuery() }),
      });

      const body = await response.json();
      expect(body.errors).toBeUndefined();
      expect(body.data.__schema.types.length).toBeGreaterThan(0);
    });

    it("enforces the alias count limit (max 15)", async () => {
      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      // 16 aliases in a single query
      const aliases = Array.from({ length: 16 }, (_, i) => `a${i}: me { id }`).join("\n");
      const aliasedQuery = `query { ${aliases} }`;

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: aliasedQuery }),
      });

      const body = await response.json();
      expect(body.errors).toBeDefined();
      expect(body.errors[0].message).toMatch(/alias count|too many aliases/i);
    });
  });

  // =========================================================================
  // 3. Execution & Context Construction
  // =========================================================================
  describe("Context Construction & Execution", () => {
    it("passes user, tenantId, dbAdapter, cms, pubSub, loaders and publicationFilter into resolver context", async () => {
      const adapter = createMockDbAdapter("tenant-99");
      const yogaApp = await _getYogaApp(adapter, "tenant-99");

      const response = await yogaApp.fetch(
        "http://localhost/api/graphql",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "{ collections { id } }" }),
        },
        {
          user: { _id: "usr_123", email: "u@test.dev" },
          tenantId: "tenant-99",
          dbAdapter: adapter,
          cms: { db: adapter },
          loaders: { fakeLoader: true },
          publicationFilter: "published",
        } as any,
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.errors).toBeUndefined();
      expect(body.data.collections).toEqual([{ id: "c1" }]);

      const ctx = capturedContexts.at(-1);
      expect(ctx).toBeDefined();
      expect(ctx.user._id).toBe("usr_123");
      expect(ctx.tenantId).toBe("tenant-99");
      expect(ctx.dbAdapter).toBe(adapter);
      expect(ctx.cms).toEqual({ db: adapter });
      expect(ctx.pubSub).toBe(mockPubSub);
      expect(ctx.publicationFilter).toBe("published");
      expect(ctx.loaders).toEqual({ fakeLoader: true });
    });

    it("merges per-collection type field resolvers for every root collection in one query", async () => {
      registerCollections.mockResolvedValueOnce({
        typeDefs: `
          type Pages { title: String slug: String status: String }
          type TeamMembers { namename: String rolerole: String status: String }
        `,
        queryFields: [
          "Pages(limit: Int, locale: String, skip: Int): [Pages]",
          "TeamMembers: [TeamMembers]",
        ],
      });
      collectionsResolvers.mockResolvedValueOnce({
        Query: {
          Pages: () => [{ title: { en: "Home", de: "Start" }, slug: "home", status: "published" }],
          TeamMembers: () => [
            { namename: { en: "Ada", de: "Ada-DE" }, rolerole: "Admin", status: "active" },
          ],
        },
        // Mirrors the real localized field resolvers registered per collection type.
        Pages: { title: (p: any) => p.title?.en ?? null },
        TeamMembers: { namename: (p: any) => p.namename?.en ?? null },
        Mutation: {},
      });

      const adapter = createMockDbAdapter("tenant-localized-fields");
      const yogaApp = await _getYogaApp(adapter, "tenant-localized-fields");

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query:
            "{ Pages(limit: 5) { title slug status } TeamMembers { namename rolerole status } }",
        }),
      });

      const body = await response.json();
      expect(body.errors).toBeUndefined();
      expect(body.data.Pages[0]).toEqual({
        title: "Home",
        slug: "home",
        status: "published",
      });
      expect(body.data.TeamMembers[0]).toEqual({
        namename: "Ada",
        rolerole: "Admin",
        status: "active",
      });
    });

    it("returns a GraphQL error envelope for unknown fields", async () => {
      const adapter = createMockDbAdapter();
      const yogaApp = await _getYogaApp(adapter, "global");

      const response = await yogaApp.fetch("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ doesNotExist { id } }" }),
      });

      const body = await response.json();
      expect(body.errors).toBeDefined();
      expect(body.errors[0].message).toMatch(/Cannot query field/i);
    });
  });

  describe("BoundedJITCache", () => {
    it("caches compilation entries and preserves LRU order", () => {
      const cache = new BoundedJITCache(2);
      const entry1 = { query: vi.fn(), stringify: JSON.stringify };
      const entry2 = { query: vi.fn(), stringify: JSON.stringify };
      const entry3 = { query: vi.fn(), stringify: JSON.stringify };

      cache.set("query1", entry1);
      cache.set("query2", entry2);

      expect(cache.get("query1")).toBe(entry1);
      expect(cache.get("query2")).toBe(entry2);

      // Access query1 to make query2 the LRU victim
      expect(cache.get("query1")).toBe(entry1);

      // Adding query3 evicts query2
      cache.set("query3", entry3);
      expect(cache.get("query1")).toBe(entry1);
      expect(cache.get("query2")).toBeUndefined();
      expect(cache.get("query3")).toBe(entry3);

      // Clear removes all entries
      cache.clear();
      expect(cache.get("query1")).toBeUndefined();
      expect(cache.get("query3")).toBeUndefined();
    });
  });

  // =========================================================================
  // 4. APQ (Automatic Persisted Queries) Tenant Isolation
  // =========================================================================
  describe("APQ Tenant Isolation (handleRequest)", () => {
    function makeApqEvent(
      body: Record<string, unknown>,
      tenantId: string,
      adapter: ReturnType<typeof createMockDbAdapter>,
    ) {
      const request = new Request("http://localhost/api/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        request,
        url: new URL(request.url),
        cookies: { get: () => undefined, set: () => {}, delete: () => {}, getAll: () => [] },
        locals: {
          user: createMockUser({ _id: "apq-user", role: "admin", isAdmin: true }),
          tenantId,
          roles: [{ _id: "admin", name: "Administrator", isAdmin: true, permissions: ["*"] }],
          dbAdapter: adapter,
        },
      } as any;
    }

    it("isolates registered APQ hashes by tenant and enforces digest integrity", async () => {
      const query = "{ collections { id } }";
      const sha256Hash = createHash("sha256").update(query, "utf8").digest("hex");
      const adapterA = createMockDbAdapter("tenant-apq-a");
      const adapterB = createMockDbAdapter("tenant-apq-b");

      // Reject malformed non-64-hex APQ keys before cache access.
      const invalidRes = await graphqlPost(
        makeApqEvent(
          { extensions: { persistedQuery: { version: 1, sha256Hash: "not-a-sha256" } } },
          "tenant-apq-a",
          adapterA,
        ),
      );
      const invalidBody = await invalidRes.json();
      expect(invalidBody.errors?.[0]?.extensions?.code).toBe("PERSISTED_QUERY_HASH_INVALID");
      expect(invalidBody.data).toBeUndefined();

      // Reject mismatched query + digest to prevent cache poisoning.
      const wrongHash = "0".repeat(64);
      const mismatchRes = await graphqlPost(
        makeApqEvent(
          { query, extensions: { persistedQuery: { version: 1, sha256Hash: wrongHash } } },
          "tenant-apq-a",
          adapterA,
        ),
      );
      const mismatchBody = await mismatchRes.json();
      expect(mismatchBody.errors?.[0]?.extensions?.code).toBe("PERSISTED_QUERY_HASH_MISMATCH");
      expect(mismatchBody.data).toBeUndefined();

      // Register query under Tenant A.
      const registerRes = await graphqlPost(
        makeApqEvent(
          { query, extensions: { persistedQuery: { version: 1, sha256Hash } } },
          "tenant-apq-a",
          adapterA,
        ),
      );
      expect(registerRes.status).toBe(200);
      const registerBody = await registerRes.json();
      expect(registerBody.errors).toBeUndefined();
      expect(registerBody.data?.collections).toEqual([{ id: "c1" }]);

      // Same tenant resolves the hash-only APQ lookup.
      const hitRes = await graphqlPost(
        makeApqEvent(
          { extensions: { persistedQuery: { version: 1, sha256Hash } } },
          "tenant-apq-a",
          adapterA,
        ),
      );
      expect(hitRes.status).toBe(200);
      const hitBody = await hitRes.json();
      expect(hitBody.errors).toBeUndefined();
      expect(hitBody.data?.collections).toEqual([{ id: "c1" }]);

      // Different tenant MUST NOT resolve Tenant A's persisted query hash.
      const leakRes = await graphqlPost(
        makeApqEvent(
          { extensions: { persistedQuery: { version: 1, sha256Hash } } },
          "tenant-apq-b",
          adapterB,
        ),
      );
      expect(leakRes.status).toBe(200);
      const leakBody = await leakRes.json();
      expect(leakBody.data).toBeUndefined();
      expect(leakBody.errors?.[0]?.extensions?.code).toBe("PERSISTED_QUERY_NOT_FOUND");
      expect(mockCacheService.set).toHaveBeenCalledWith(
        `apq:${sha256Hash}`,
        query,
        expect.any(Number),
        "tenant-apq-a",
        undefined,
        ["graphql", "apq"],
      );
      expect(mockCacheService.getSync).toHaveBeenCalledWith(`apq:${sha256Hash}`, "tenant-apq-b");
    });
  });
});

// ---------------------------------------------------------------------------
// Whitebox security rules + dispatcher auth / CSRF gates
// ---------------------------------------------------------------------------
const ruleTestSchema = buildSchema(`
  type User {
    _id: String
    email: String
    friends: [User]
  }
  type Query {
    users: [User]
    me: User
  }
`);

describe("GraphQL Whitebox Native Security Rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should allow a normal admin query (depth < limit)", () => {
    const query = `
          query {
            users {
              _id
              email
            }
          }
        `;
    const ast = parse(query);
    const errors = validate(ruleTestSchema, ast, [createDepthLimitRule(8)]);
    expect(errors).toHaveLength(0);
  });

  it("should reject a deep recursive query (depth > maxDepth)", () => {
    const query = `
          query {
            users {
              friends {
                friends {
                  friends {
                    friends {
                      friends {
                        friends {
                          friends {
                            friends {
                              _id
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        `;
    const ast = parse(query);
    const errors = validate(ruleTestSchema, ast, [createDepthLimitRule(8)]);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.message.includes("Query exceeds maximum allowed depth"))).toBe(
      true,
    );
  });

  it("should allow a query with acceptable aliases", () => {
    const query = `
          query {
            u1: users { _id }
            u2: users { _id }
          }
        `;
    const ast = parse(query);
    const errors = validate(ruleTestSchema, ast, [createMaxAliasesRule(15)]);
    expect(errors).toHaveLength(0);
  });

  it("should reject a query with too many aliases", () => {
    // Build a query with 16 aliases
    let queryFields = "";
    for (let i = 0; i < 16; i++) {
      queryFields += `a${i}: users { _id }\n`;
    }
    const query = `query { ${queryFields} }`;

    const ast = parse(query);
    const errors = validate(ruleTestSchema, ast, [createMaxAliasesRule(15)]);

    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("Query uses too many aliases");
  });

  it("should reject an introspection query when the introspection block rule is applied", () => {
    const query = `
          query {
            __schema {
              types {
                name
              }
            }
          }
        `;
    const ast = parse(query);
    // The NoSchemaIntrospectionCustomRule is used in prod
    const errors = validate(ruleTestSchema, ast, [NoSchemaIntrospectionCustomRule]);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.message.toLowerCase().includes("introspection"))).toBe(true);
  });

  it("rejects GraphiQL's introspection query under the plain depth limit", () => {
    const query = `
          query IntrospectionQuery {
            __schema {
              queryType { name }
              types {
                name
                fields {
                  name
                  args { name }
                  type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { name } } } } }
                }
              }
            }
          }
        `;
    const ast = parse(query);

    const strict = validate(ruleTestSchema, ast, [createDepthLimitRule(8)]);
    expect(strict.some((e) => e.message.includes("Query exceeds maximum allowed depth"))).toBe(
      true,
    );
  });

  it("exempts the introspection subtree when the playground rule is used", () => {
    const query = `
          query IntrospectionQuery {
            __schema {
              queryType { name }
              types {
                name
                fields {
                  name
                  args { name }
                  type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { name } } } } }
                }
              }
            }
          }
        `;
    const ast = parse(query);

    const errors = validate(ruleTestSchema, ast, [
      createDepthLimitRule(8, { exemptIntrospection: true }),
    ]);
    expect(errors).toHaveLength(0);
  });

  it("still rejects deep non-introspection queries with the playground rule", () => {
    const query = `
          query {
            users { friends { friends { friends { friends { friends { friends { friends { friends { _id } } } } } } } } }
          }
        `;
    const ast = parse(query);

    const errors = validate(ruleTestSchema, ast, [
      createDepthLimitRule(8, { exemptIntrospection: true }),
    ]);
    expect(errors.some((e) => e.message.includes("Query exceeds maximum allowed depth"))).toBe(
      true,
    );
  });
});

describe("GraphQL dispatcher auth gate (catch-all /api/graphql)", () => {
  it("rejects unauthenticated GraphQL POST with 401", async () => {
    const res = await invokeGraphql(
      "{ __typename }",
      {},
      { user: null, tenantId: "t1", bypass: false },
    );
    expect(res.status).toBe(401);
  });

  it("does not return 401 for authenticated admin (may 200/4xx/5xx deeper)", async () => {
    const admin = createMockUser({ _id: "u1", role: "admin", isAdmin: true });
    const res = await invokeGraphql(
      "{ __typename }",
      {},
      {
        user: admin,
        tenantId: "t1",
        roles: [{ _id: "admin", name: "Administrator", isAdmin: true, permissions: ["*"] }],
        bypass: true,
      },
    );
    expect(res.status).not.toBe(401);
  });
});

describe("GraphQL CSRF gate (parity with REST dispatcher)", () => {
  const admin = () => createMockUser({ _id: "u1", role: "admin", isAdmin: true });

  // The global unit setup sets TEST_MODE=true (the gate mirrors the REST
  // dispatcher's skip) — stub it off so the gate itself is under test.
  beforeEach(() => {
    vi.stubEnv("TEST_MODE", "false");
    vi.stubEnv("JWT_SECRET_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects cross-origin POST without the double-submit token (403 CSRF_VIOLATION)", async () => {
    const res = await invokeGraphql(
      "mutation { ping }",
      {},
      {
        user: admin(),
        tenantId: "t1",
        bypass: true,
        // Cross-origin attack shape: hostile Origin, no CSRF header.
        headers: { host: "localhost", origin: "https://evil.example.com", "x-csrf-token": "" },
      },
    );
    expect(res.status).toBe(403);
  });

  it("accepts same-origin POST via the origin fast path", async () => {
    const res = await invokeGraphql(
      "{ __typename }",
      {},
      {
        user: admin(),
        tenantId: "t1",
        bypass: true,
        headers: { host: "localhost", origin: "http://localhost", "x-csrf-token": "" },
      },
    );
    expect(res.status).not.toBe(403);
  });

  it("accepts POST with a matching double-submit token (no origin)", async () => {
    // Default mock-event shape: CSRF cookie + header for state-changing methods.
    const res = await invokeGraphql(
      "{ __typename }",
      {},
      { user: admin(), tenantId: "t1", bypass: true },
    );
    expect(res.status).not.toBe(403);
  });

  it("exempts server-to-server API-key callers (no cookie to ride)", async () => {
    const res = await invokeGraphql(
      "mutation { ping }",
      {},
      {
        user: createMockUser({ _id: "k1", role: "admin", isAdmin: true, isApiKey: true }),
        tenantId: "t1",
        bypass: true,
        headers: { host: "localhost", origin: "https://service.example.com", "x-csrf-token": "" },
      },
    );
    expect(res.status).not.toBe(403);
  });
});

/**
 * Defense-in-depth mirrors the Subscription.subscribe guards in
 * src/routes/api/graphql/+server.ts (contentStructureUpdated, entryUpdated, onPing).
 * Source-guard asserts all three resolvers still check context.user (prevents a
 * silent regression if a subscribe is re-inlined).
 */
describe("GraphQL subscription subscribe() requires context.user (P1)", () => {
  it("source keeps context.user guards on all three subscription fields", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(process.cwd(), "src/routes/api/graphql/+server.ts"), "utf8");
    // Three subscribe handlers must each re-assert auth (defense-in-depth)
    const guards = src.match(/if\s*\(\s*!context\.user\s*\)\s*throw\s+new\s+AppError/g) || [];
    expect(guards.length).toBeGreaterThanOrEqual(3);
    expect(src).toContain("contentStructureUpdated");
    expect(src).toContain("entryUpdated");
    expect(src).toContain("onPing");
  });

  it("isGraphqlReadOperation skips leading comments before detecting mutation/subscription", () => {
    expect(isGraphqlReadOperation("# comment\nmutation { deleteUser(id: 1) }")).toBe(false);
    expect(isGraphqlReadOperation("  # first\n  # second\n  subscription { onEvent }")).toBe(false);
    expect(isGraphqlReadOperation("# comment\nquery { posts { _id } }")).toBe(true);
  });
});

const GLOBAL_ADMIN_ROLE = {
  _id: "admin",
  name: "Administrator",
  isAdmin: true,
  permissions: ["*"],
  tenantId: null,
};
const TENANT_ADMIN_ROLE = {
  _id: "admin",
  name: "Administrator",
  isAdmin: true,
  permissions: ["*"],
  tenantId: "tenant-a",
};

function tenantOverrideEvent(options: {
  queryTenant?: string;
  sessionTenant?: string;
  user?: ReturnType<typeof createMockUser>;
  roles?: Array<Record<string, unknown>>;
  locals?: Record<string, unknown>;
  adapter?: unknown;
}) {
  const sessionTenant = options.sessionTenant ?? "tenant-a";
  const search =
    options.queryTenant === undefined ? "" : `?tenantId=${encodeURIComponent(options.queryTenant)}`;
  const request = new Request(`http://localhost/api/graphql${search}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "{ collections { id } }" }),
  });
  const adapter = options.adapter ?? createMockDbAdapter(sessionTenant);
  return {
    request,
    url: new URL(request.url),
    cookies: { get: () => undefined, set: () => {}, delete: () => {}, getAll: () => [] },
    locals: {
      user:
        options.user ??
        createMockUser({ _id: "u1", role: "admin", isAdmin: true, tenantId: sessionTenant }),
      tenantId: sessionTenant,
      roles: options.roles ?? [],
      dbAdapter: adapter,
      ...options.locals,
    },
  };
}

describe("GraphQL tenantId override (?tenantId=)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedContexts.length = 0;
    mockContentSystem.version = 1;
    mockAnalyzeQueryCost.mockReturnValue({ allowed: true, cost: 50 });
  });

  it("rejects a cross-tenant override by a non-system-admin with 403 FORBIDDEN and audits the failure", async () => {
    const user = createMockUser({
      _id: "u-tenant",
      role: "admin",
      isAdmin: true,
      tenantId: "tenant-a",
    });
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: false, reason: "tenant-bound" });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-b",
      user,
      roles: [TENANT_ADMIN_ROLE],
      locals: { isAdmin: true },
    });

    await expect(graphqlPost(event as never)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      message: "Forbidden: Cannot override tenantId",
    });

    expect(mockEvaluateSystemAdmin).toHaveBeenCalledWith(user, [TENANT_ADMIN_ROLE]);
    expect(mockRecordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cross_tenant_access",
        result: "failure",
        actor: user,
        targetTenantId: "tenant-b",
        path: "/api/graphql",
        details: { reason: "tenant-bound", code: "FORBIDDEN_OR_INVALID_TENANT" },
      }),
    );
    expect(event.locals.tenantId).toBe("tenant-a");
  });

  it("rejects an invalid tenantId format for a system admin with 400 INVALID_TENANT_ID", async () => {
    const user = createMockUser({ _id: "sys", role: "admin", isAdmin: true, tenantId: null });
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });
    const event = tenantOverrideEvent({
      queryTenant: "bad/tenant!",
      sessionTenant: "tenant-a",
      user,
      roles: [GLOBAL_ADMIN_ROLE],
      locals: { isAdmin: true },
    });

    await expect(graphqlPost(event as never)).rejects.toMatchObject({
      status: 400,
      code: "INVALID_TENANT_ID",
      message: "Invalid tenantId format",
    });

    expect(mockRecordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cross_tenant_access",
        result: "failure",
        targetTenantId: "bad/tenant!",
        details: expect.objectContaining({ code: "FORBIDDEN_OR_INVALID_TENANT" }),
      }),
    );
    expect(event.locals.tenantId).toBe("tenant-a");
  });

  it("applies a valid cross-tenant override for a system admin, audits success, and exposes isTenantOverride", async () => {
    const user = createMockUser({ _id: "sys", role: "admin", isAdmin: true, tenantId: null });
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-b",
      sessionTenant: "tenant-a",
      user,
      roles: [GLOBAL_ADMIN_ROLE],
      locals: { isAdmin: true },
    });

    const response = await graphqlPost(event as never);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.data?.collections).toEqual([{ id: "c1" }]);

    expect(event.locals.tenantId).toBe("tenant-b");
    expect(mockRecordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cross_tenant_access",
        result: "success",
        actor: user,
        targetTenantId: "tenant-b",
        path: "/api/graphql",
      }),
    );
    const ctx = capturedContexts.at(-1);
    expect(ctx.tenantId).toBe("tenant-b");
    expect(ctx.isTenantOverride).toBe(true);
    expect(ctx.roles).toEqual([GLOBAL_ADMIN_ROLE]);
  });

  it("accepts a same-tenant override for a system admin without a cross-tenant audit", async () => {
    const user = createMockUser({ _id: "sys", role: "admin", isAdmin: true, tenantId: null });
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-a",
      sessionTenant: "tenant-a",
      user,
      roles: [GLOBAL_ADMIN_ROLE],
      locals: { isAdmin: true },
    });

    const response = await graphqlPost(event as never);
    expect(response.status).toBe(200);
    expect(mockRecordSystemAdminAudit).not.toHaveBeenCalled();
    expect(event.locals.tenantId).toBe("tenant-a");
    const ctx = capturedContexts.at(-1);
    expect(ctx.tenantId).toBe("tenant-a");
    expect(ctx.isTenantOverride).toBe(true);
  });

  it("hydrates roles tenant-scoped for a tenant-bound admin before deciding the override", async () => {
    const user = createMockUser({
      _id: "u-hyd",
      role: "admin",
      isAdmin: true,
      tenantId: "tenant-a",
    });
    const installedRoles = [{ ...TENANT_ADMIN_ROLE }];
    const getAllRoles = vi.fn().mockResolvedValueOnce(installedRoles);
    vi.mocked(getDb).mockReturnValueOnce({ auth: { getAllRoles } } as never);
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-a",
      sessionTenant: "tenant-a",
      user,
      roles: [],
      locals: { isAdmin: true },
    });

    const response = await graphqlPost(event as never);
    expect(response.status).toBe(200);
    expect(getAllRoles).toHaveBeenCalledWith({ tenantId: "tenant-a" });
    expect(event.locals.roles).toEqual(installedRoles);
    expect(mockEvaluateSystemAdmin).toHaveBeenCalledWith(user, installedRoles);
  });

  it("hydrates roles with a system scope for a tenantless admin before deciding the override", async () => {
    const user = createMockUser({ _id: "sys", role: "admin", isAdmin: true, tenantId: null });
    const installedRoles = [{ ...GLOBAL_ADMIN_ROLE }];
    const getAllRoles = vi.fn().mockResolvedValueOnce(installedRoles);
    vi.mocked(getDb).mockReturnValueOnce({ auth: { getAllRoles } } as never);
    mockEvaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-b",
      sessionTenant: "tenant-a",
      user,
      roles: [],
      locals: { isAdmin: true },
    });

    const response = await graphqlPost(event as never);
    expect(response.status).toBe(200);
    const options = getAllRoles.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).not.toHaveProperty("tenantId");
    expect(options).toMatchObject({
      systemScope: expect.objectContaining({ kind: "system", reason: "auth-bootstrap" }),
    });
    expect(event.locals.tenantId).toBe("tenant-b");
    expect(event.locals.roles).toEqual(installedRoles);
    expect(mockEvaluateSystemAdmin).toHaveBeenCalledWith(user, installedRoles);
  });

  it("falls back to the unhydrated roles when role hydration throws", async () => {
    const user = createMockUser({
      _id: "u-hyd-fail",
      role: "admin",
      isAdmin: true,
      tenantId: "tenant-a",
    });
    const getAllRoles = vi.fn().mockRejectedValueOnce(new Error("roles table unavailable"));
    vi.mocked(getDb).mockReturnValueOnce({ auth: { getAllRoles } } as never);
    mockEvaluateSystemAdmin.mockReturnValueOnce({
      isSystemAdmin: false,
      reason: "roles-unavailable",
    });
    const event = tenantOverrideEvent({
      queryTenant: "tenant-b",
      sessionTenant: "tenant-a",
      user,
      roles: [],
      locals: { isAdmin: true },
    });

    await expect(graphqlPost(event as never)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });

    expect(getAllRoles).toHaveBeenCalledWith({ tenantId: "tenant-a" });
    expect(event.locals.roles).toEqual([]);
    expect(mockEvaluateSystemAdmin).toHaveBeenCalledWith(user, []);
    expect(mockRecordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ result: "failure", targetTenantId: "tenant-b" }),
    );
  });

  it("leaves behaviour unchanged when the tenantId query parameter is absent", async () => {
    const user = createMockUser({
      _id: "u1",
      role: "admin",
      isAdmin: true,
      tenantId: "tenant-a",
    });
    const event = tenantOverrideEvent({ user, roles: [TENANT_ADMIN_ROLE] });

    const response = await graphqlPost(event as never);
    expect(response.status).toBe(200);
    expect(mockEvaluateSystemAdmin).not.toHaveBeenCalled();
    expect(mockRecordSystemAdminAudit).not.toHaveBeenCalled();
    expect(event.locals.tenantId).toBe("tenant-a");
    const ctx = capturedContexts.at(-1);
    expect(ctx.tenantId).toBe("tenant-a");
    expect(ctx.isTenantOverride).toBe(false);
  });

  it("awaits contentSystem.waitForReload when a reload is in progress", async () => {
    mockContentSystem.isReloading = true;
    mockContentSystem.waitForReload.mockClear();
    try {
      const user = createMockUser({ _id: "u1", role: "admin", isAdmin: true });
      const event = tenantOverrideEvent({ user, roles: [TENANT_ADMIN_ROLE] });
      const response = await graphqlPost(event as never);
      expect(response.status).toBe(200);
      expect(mockContentSystem.waitForReload).toHaveBeenCalledTimes(1);
    } finally {
      mockContentSystem.isReloading = false;
    }
  });
});
