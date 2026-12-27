/**
 * @file tests/unit/api/graphql-apq.test.ts
 * @description Unit tests for GraphQL Automatic Persisted Queries (APQ) protocol and L1/L2 Redis caching.
 */
import { createHash } from "node:crypto";

import { describe, it, expect, vi, beforeEach } from "vitest";
import { POST, GET } from "@src/routes/api/graphql/+server";
import { cacheService } from "@src/databases/cache/cache-service";
import { createMockUser } from "../utils/mock-factories";

const cacheStore = new Map<string, any>();

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: vi.fn(
      async (key: string, tenantId?: string) =>
        cacheStore.get(`${tenantId || "default"}:${key}`) ?? null,
    ),
    getSync: vi.fn(
      (key: string, tenantId?: string) => cacheStore.get(`${tenantId || "default"}:${key}`) ?? null,
    ),
    set: vi.fn(async (key: string, val: any, _ttl: number, tenantId?: string) => {
      cacheStore.set(`${tenantId || "default"}:${key}`, val);
    }),
    delete: vi.fn(async (key: string, tenantId?: string) => {
      cacheStore.delete(`${tenantId || "default"}:${key}`);
    }),
    generateKey: vi.fn(
      (key: string, tenantId?: string) => `tenant:${tenantId || "default"}:${key}`,
    ),
    // Collection generations fence shared-L2 list/GraphQL refills after a write
    // (see response-cache `generationMatches`). Static values are enough here.
    getCollectionEpoch: vi.fn(() => 0),
    bumpCollectionEpoch: vi.fn(() => 1),
  },
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: {},
    auth: {},
    media: {},
    system: {},
    collection: {},
    isConnected: () => true,
  },
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn().mockReturnValue({
    crud: {},
    auth: {},
    media: {},
    system: {},
    collection: {},
    isConnected: () => true,
  }),
  isDbConnected: vi.fn().mockReturnValue(true),
  getAuth: vi.fn().mockReturnValue({}),
}));

vi.mock("@src/content/index.server", () => ({
  contentStore: {
    isReloading: false,
    waitForReload: vi.fn().mockResolvedValue(undefined),
    getCollections: vi.fn().mockReturnValue([]),
  },
  contentSystem: {
    version: 1,
    isReloading: false,
    waitForReload: vi.fn().mockResolvedValue(undefined),
    getCollections: vi.fn().mockReturnValue([]),
    getHealthStatus: vi.fn().mockReturnValue({ status: "healthy" }),
  },
}));

describe("GraphQL Automatic Persisted Queries (APQ)", () => {
  const mockUser = createMockUser({ role: "admin", isAdmin: true });
  const testQuery = "query TestApq { contentSystemHealth { status } }";
  const testHash = createHash("sha256").update(testQuery, "utf8").digest("hex");

  const postApq = (body: Record<string, unknown>) => {
    const url = new URL("http://localhost:5173/api/graphql");
    return {
      request: new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      locals: {
        user: mockUser,
        tenantId: "global",
      },
    } as any;
  };

  beforeEach(async () => {
    await cacheService.delete(`apq:${testHash}`, "global");
  });

  it("returns PERSISTED_QUERY_NOT_FOUND when APQ hash is not registered and query is missing", async () => {
    const url = new URL("http://localhost:5173/api/graphql");
    const body = {
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: testHash,
        },
      },
    };

    const event = {
      request: new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      locals: {
        user: mockUser,
        tenantId: "global",
      },
    } as any;

    const response = await POST(event);
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors).toBeDefined();
    expect(json.errors[0].extensions.code).toBe("PERSISTED_QUERY_NOT_FOUND");
    expect(json.errors[0].message).toBe("PersistedQueryNotFound");
  });

  it("registers APQ hash when both query and hash are provided in POST", async () => {
    const url = new URL("http://localhost:5173/api/graphql");
    const body = {
      query: testQuery,
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: testHash,
        },
      },
    };

    const event = {
      request: new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      locals: {
        user: mockUser,
        tenantId: "global",
      },
    } as any;

    const response = await POST(event);
    expect(response.status).toBe(200);

    // Verify the registration is readable through the async cache path (the same
    // path a later hash-only request uses).
    expect(await cacheService.get<string>(`apq:${testHash}`, "global")).toBe(testQuery);
  });

  it("resolves and executes registered APQ hash without query string in subsequent requests", async () => {
    // 1. Pre-register query in cacheService
    await cacheService.set(`apq:${testHash}`, testQuery, 3600, "global");

    // 2. Request with hash only
    const url = new URL("http://localhost:5173/api/graphql");
    const body = {
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: testHash,
        },
      },
    };

    const event = {
      request: new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      locals: {
        user: mockUser,
        tenantId: "global",
      },
    } as any;

    const response = await POST(event);
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors).toBeUndefined();
    expect(json.data).toBeDefined();
  });

  it("supports GET requests with extensions query parameter", async () => {
    await cacheService.set(`apq:${testHash}`, testQuery, 3600, "global");

    const extensionsStr = JSON.stringify({
      persistedQuery: {
        version: 1,
        sha256Hash: testHash,
      },
    });
    const url = new URL(
      `http://localhost:5173/api/graphql?extensions=${encodeURIComponent(extensionsStr)}`,
    );

    const event = {
      request: new Request(url, { method: "GET" }),
      url,
      locals: {
        user: mockUser,
        tenantId: "global",
      },
    } as any;

    const response = await GET(event);
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors).toBeUndefined();
    expect(json.data).toBeDefined();
  });

  it("rejects a hash that is not the sha256 of the query and does not write to cache", async () => {
    const mismatchedHash = createHash("sha256")
      .update("query OtherQuery { contentSystemHealth { status } }", "utf8")
      .digest("hex");
    vi.mocked(cacheService.set).mockClear();

    const response = await POST(
      postApq({
        query: testQuery,
        extensions: { persistedQuery: { version: 1, sha256Hash: mismatchedHash } },
      }),
    );
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors).toBeDefined();
    expect(json.errors[0].extensions.code).toBe("PERSISTED_QUERY_HASH_MISMATCH");
    expect(json.errors[0].message).toBe("PersistedQueryHashMismatch");
    expect(cacheService.set).not.toHaveBeenCalled();
    expect(cacheStore.has(`global:apq:${mismatchedHash}`)).toBe(false);
    expect(cacheStore.has(`global:apq:${testHash}`)).toBe(false);
  });

  it("rejects a malformed hash (wrong length) before touching the cache", async () => {
    vi.mocked(cacheService.set).mockClear();
    vi.mocked(cacheService.get).mockClear();
    vi.mocked(cacheService.getSync).mockClear();

    const response = await POST(
      postApq({
        query: testQuery,
        extensions: { persistedQuery: { version: 1, sha256Hash: "abc123" } },
      }),
    );
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors[0].extensions.code).toBe("PERSISTED_QUERY_HASH_INVALID");
    expect(json.errors[0].message).toBe("PersistedQueryHashInvalid");
    expect(cacheService.getSync).not.toHaveBeenCalled();
    expect(cacheService.get).not.toHaveBeenCalled();
    expect(cacheService.set).not.toHaveBeenCalled();
  });

  it("rejects a malformed hash (non-hex) before touching the cache", async () => {
    vi.mocked(cacheService.set).mockClear();
    vi.mocked(cacheService.get).mockClear();
    vi.mocked(cacheService.getSync).mockClear();

    const response = await POST(
      postApq({
        query: testQuery,
        extensions: { persistedQuery: { version: 1, sha256Hash: "z".repeat(64) } },
      }),
    );
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.errors[0].extensions.code).toBe("PERSISTED_QUERY_HASH_INVALID");
    expect(cacheService.getSync).not.toHaveBeenCalled();
    expect(cacheService.get).not.toHaveBeenCalled();
    expect(cacheService.set).not.toHaveBeenCalled();
  });

  it("accepts a valid uppercase sha256 hash and caches the query", async () => {
    const upperHash = testHash.toUpperCase();
    vi.mocked(cacheService.set).mockClear();

    const response = await POST(
      postApq({
        query: testQuery,
        extensions: { persistedQuery: { version: 1, sha256Hash: upperHash } },
      }),
    );
    expect(response.status).toBe(200);

    expect(cacheService.set).toHaveBeenCalled();
    expect(cacheStore.get(`global:apq:${upperHash}`)).toBe(testQuery);
  });

  it("keeps both registrations when two clients register concurrently", async () => {
    const queries = [
      "query ConcurrentA { contentSystemHealth { status } }",
      "query ConcurrentB { contentSystemHealth { status } }",
    ];
    const hashes = queries.map((query) => createHash("sha256").update(query, "utf8").digest("hex"));

    const register = (query: string, sha256Hash: string) => {
      const url = new URL("http://localhost:5173/api/graphql");
      return POST({
        request: new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query,
            extensions: { persistedQuery: { version: 1, sha256Hash } },
          }),
        }),
        url,
        locals: { user: mockUser, tenantId: "global" },
      } as unknown as Parameters<typeof POST>[0]);
    };

    const responses = await Promise.all([
      register(queries[0], hashes[0]),
      register(queries[1], hashes[1]),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    // Neither concurrent registration may clobber the other.
    expect(await cacheService.get<string>(`apq:${hashes[0]}`, "global")).toBe(queries[0]);
    expect(await cacheService.get<string>(`apq:${hashes[1]}`, "global")).toBe(queries[1]);
  });
});
