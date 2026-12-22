/**
 * @file tests/unit/setup-mocks.ts
 * @description Core service mocks for the unit-test setup. Loaded lazily by
 * tests/unit/setup.ts only when mocks are enabled, so real-DB and benchmark
 * suites do not parse or evaluate this block.
 */

export interface CoreMockDeps {
  mock: any;
  moduleMock: (path: string, factory: () => any) => void;
  setGlobal: (name: string, value: any) => void;
  isTestTarget: (name: string) => boolean;
  CacheCategory: any;
  settingsExports: any;
  isBun: boolean;
  mockLogger: any;
}

export function registerCoreServiceMocks({
  mock,
  moduleMock,
  setGlobal,
  isTestTarget,
  CacheCategory,
  settingsExports,
  isBun,
  mockLogger,
}: CoreMockDeps) {
  const mockMetricsService = {
    incrementRequests: mock(() => {}),
    incrementErrors: mock(() => {}),
    recordResponseTime: mock(() => {}),
    incrementAuthValidations: mock(() => {}),
    incrementAuthFailures: mock(() => {}),
    recordAuthCacheHit: mock(() => {}),
    recordAuthCacheMiss: mock(() => {}),
    incrementApiRequests: mock(() => {}),
    incrementApiErrors: mock(() => {}),
    recordApiCacheHit: mock(() => {}),
    recordApiCacheMiss: mock(() => {}),
    incrementRateLimitViolations: mock(() => {}),
    incrementCSPViolations: mock(() => {}),
    incrementSecurityViolations: mock(() => {}),
    recordHookExecutionTime: mock(() => {}),
    recordGraphqlSchemaHit: mock(() => {}),
    recordGraphqlSchemaMiss: mock(() => {}),
    recordGraphqlResponseHit: mock(() => {}),
    recordGraphqlResponseMiss: mock(() => {}),
    getReport: mock(() => ({
      timestamp: Date.now(),
      uptime: 0,
      requests: { total: 0, errors: 0, errorRate: 0, avgResponseTime: 0 },
      authentication: {
        validations: 0,
        failures: 0,
        successRate: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
      },
      api: {
        requests: 0,
        errors: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
      },
      graphql: {
        schemaHits: 0,
        schemaMisses: 0,
        schemaRebuildMs: 0,
        responseHits: 0,
        responseMisses: 0,
        schemaHitRate: 0,
        responseHitRate: 0,
      },
      security: { rateLimitViolations: 0, cspViolations: 0, authFailures: 0 },
      performance: { slowRequests: 0, avgHookExecutionTime: 0, bottlenecks: [] },
    })),
    reset: mock(() => {}),
    exportPrometheus: mock(() => ""),
    destroy: mock(() => {}),
  };

  const mockSecurityResponseService = {
    analyzeRequest: mock(() => Promise.resolve({ level: "none", action: "allow" })),
    checkRateLimit: mock(() => ({ allowed: true, limit: 100, count: 0 })),
    blockIp: mock(() => Promise.resolve()),
    reportSecurityEvent: mock(() => {}),
    isBlocked: mock(() => false),
    getThrottleStatus: mock(() => ({ throttled: false, factor: 1 })),
    getActiveIncidents: mock(() => []),
    getSecurityStats: mock(() => ({
      activeIncidents: 0,
      blockedIPs: 0,
      throttledIPs: 0,
      totalIncidents: 0,
      rateLimitEntries: 0,
      threatLevelDistribution: {
        none: 0,
        low: 0,
        medium: 0,
        high: 0,
        critical: 0,
      },
    })),
    resolveIncident: mock(() => true),
    unblockIP: mock(() => true),
  };

  // Replace legacy metricsMock with consolidated mockMetricsService
  setGlobal("metricsService", mockMetricsService);

  const cacheMock = {
    get: mock(async () => null),
    getSync: mock(() => null),
    getMany: mock(async (keys: string[]) => Array(keys.length).fill(null)),
    set: mock(async () => {}),
    setSync: mock(() => {}),
    setWithCategory: mock(async () => {}),
    connectL2ForTest: mock(async () => {}),
    delete: mock(async () => {}),
    clearByPattern: mock(async () => true),
    clearByTags: mock(async () => {}),
    invalidateAll: mock(async () => {}),
    invalidateByCategory: mock(async () => {}),
    invalidateCollection: mock(async () => {}),
    reconfigure: mock(async () => true),
    initialize: mock(async () => true),
    cleanup: mock(async () => {}),
    generateKey: mock((key: string, tenantId?: string | null) => {
      const tid =
        tenantId === undefined || tenantId === null || tenantId === ""
          ? "default"
          : String(tenantId);
      return `tenant:${tid}:${key}`;
    }),
    isNegativeHit: mock(() => false),
    recordMiss: mock(() => {}),
    setBootstrapping: mock(() => {}),
    isBootstrapping: mock(() => false),
    getRedisClient: mock(() => null),
    getStats: mock(() => ({
      hits: 0,
      misses: 0,
      evictions: 0,
      l1Hits: 0,
      l2Hits: 0,
      l1Size: 0,
      size: 0,
      deletes: 0,
    })),
    computeETag: mock(() => '"mock-etag"'),
    registerPrefetchPattern: mock(() => {}),
    getGlobalVersion: mock(async () => 0),
    incrementGlobalVersion: mock(async () => 1),
    getCollectionEpoch: mock((_collection: string, _tenantId?: string | null) => 0),
    bumpCollectionEpoch: mock((_collection: string, _tenantId?: string | null) => 1),
    trimLocal: mock(() => {}),
  };
  setGlobal("cacheService", cacheMock);
  // Whitebox suites that exercise the real CacheService (not cacheMock):
  // cache-service.test.ts, credential-auth-cache.test.ts
  if (!isTestTarget("cache-service") && !isTestTarget("credential-auth-cache")) {
    moduleMock("@src/databases/cache/cache-service", () => ({
      cacheService: cacheMock,
      default: cacheMock,
      CacheCategory,
      CacheService: class CacheServiceMock {},
      getSessionCacheTTL: mock(() => 3600),
      getUserPermCacheTTL: mock(() => 60),
      getApiCacheTTL: mock(() => 300),
      REDIS_TTL_S: 300,
      USER_COUNT_CACHE_TTL_S: 300,
      SESSION_CACHE_TTL_S: 3600,
      API_CACHE_TTL_S: 300,
      USER_PERM_CACHE_TTL_S: 60,
      USER_COUNT_CACHE_TTL_MS: 300000,
      SESSION_CACHE_TTL_MS: 3600000,
      USER_PERM_CACHE_TTL_MS: 60000,
      API_CACHE_TTL_MS: 300000,
    }));
  }

  moduleMock("sharp", () => {
    const sharpInstance: any = {
      metadata: mock(() => Promise.resolve({ width: 100, height: 100, format: "jpeg" })),
      resize: mock(() => sharpInstance),
      // Support both Buffer and { data, info } (resolveWithObject) return shapes
      toBuffer: mock((opts?: { resolveWithObject?: boolean }) =>
        opts?.resolveWithObject
          ? Promise.resolve({ data: Buffer.from("mock-buffer"), info: { size: 42 } })
          : Promise.resolve(Buffer.from("mock-buffer")),
      ),
      jpeg: mock(() => sharpInstance),
      webp: mock(() => sharpInstance),
      avif: mock(() => sharpInstance),
      composite: mock(() => sharpInstance),
      rotate: mock(() => sharpInstance),
      flop: mock(() => sharpInstance),
      flip: mock(() => sharpInstance),
      extract: mock(() => sharpInstance),
      modulate: mock(() => sharpInstance),
      png: mock(() => sharpInstance),
      linear: mock(() => sharpInstance),
      grayscale: mock(() => sharpInstance),
      greyscale: mock(() => sharpInstance),
      recomb: mock(() => sharpInstance),
      blur: mock(() => sharpInstance),
      ensureAlpha: mock(() => sharpInstance),
    };
    sharpInstance.clone = mock(() => sharpInstance);
    const sharpMock = mock(() => sharpInstance);
    (sharpMock as any).cache = mock(() => {});
    (sharpMock as any).simd = mock(() => {});
    (sharpMock as any).concurrency = mock(() => {});
    return {
      default: sharpMock,
    };
  });

  // settingsExports already registered via top-level vi.mock; Bun mirror + global for tests.
  const settingsMock = (settingsExports as any).__settingsMock ?? settingsExports;
  if (!isTestTarget("settings-service")) {
    const factory = () => settingsExports;
    try {
      if (isBun && mock?.module) {
        const sPath = import.meta.resolve("@src/services/core/settings-service");
        mock.module(sPath, factory);
        mock.module(sPath.replace(".ts", ""), factory);
      }
    } catch {
      /* ignore */
    }
    moduleMock("@src/services/core/settings-service", factory);
    moduleMock("@services/core/settings-service", factory);
  }
  setGlobal("settingsMock", settingsMock);
  setGlobal("mockLogger", mockLogger);

  const mockAuditLog = {
    log: mock(() => Promise.resolve()),
    logEvent: mock(() => Promise.resolve()),
    getLogs: mock(() => Promise.resolve([])),
    queryLogs: mock(() => Promise.resolve({ success: true, data: [] })),
  };
  const mockDbAdapter = {
    auth: {
      getUserById: mock((id: string) => Promise.resolve({ success: true, data: { _id: id } })),
      getSessionTokenData: mock(() =>
        Promise.resolve({
          success: true,
          data: {
            user_id: "user123",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      ),
      getUserBySamlId: mock(() => Promise.resolve(null)),
      getUserByEmail: mock(() => Promise.resolve(null)),
      createUser: mock(() => Promise.resolve({ success: true, data: { _id: "new-user" } })),
      createSession: mock(() => Promise.resolve({ _id: "session-123" })),
      checkUser: mock(() => Promise.resolve(null)),
      getTokenByValue: mock(() => Promise.resolve(null)),
      updateToken: mock(() => Promise.resolve({ success: true })),
      deleteTokens: mock(() => Promise.resolve(1)),
      getAllTokens: mock(() => Promise.resolve({ success: true, data: [] })),
      createToken: mock(() => Promise.resolve({ success: true, data: "token-123" })),
      getTokenById: mock(() => Promise.resolve({ success: true, data: null })),
      blockTokens: mock(() => Promise.resolve(1)),
      unblockTokens: mock(() => Promise.resolve(1)),
      updateUserAttributes: mock(() => Promise.resolve({ success: true })),
      getAllUsers: mock(() => Promise.resolve({ success: true, data: [] })),
      getUserCount: mock(() => {
        const count = (globalThis as any).__mockUserCount ?? 10;
        return Promise.resolve(count);
      }),
      getAllRoles: mock(() =>
        Promise.resolve(
          (globalThis as any).__mockRoles ?? [{ _id: "admin", isAdmin: true, name: "Admin" }],
        ),
      ),
      ensureAuth: mock(() => Promise.resolve()),
      validateSession: mock((id: string) =>
        Promise.resolve({
          _id: id || "user123",
          email: "test@example.com",
          tenantId: "default",
          role: "admin",
          permissions: [],
        }),
      ),
      createSessionCookie: mock(() => ({
        name: "session",
        value: "secret",
        attributes: {},
      })),
      authInterface: {
        getUserById: mock((id: string) => Promise.resolve({ success: true, data: { _id: id } })),
      },
    },
    system: {
      preferences: {
        get: mock(() => Promise.resolve({ success: true, data: [] })),
        set: mock(() => Promise.resolve({ success: true })),
        getMany: mock(() => Promise.resolve({ success: true, data: {} })),
        setMany: mock(() => Promise.resolve({ success: true })),
        deleteMany: mock(() => Promise.resolve({ success: true })),
      },
      widgets: {
        getActiveWidgets: mock(() => Promise.resolve({ success: true, data: [] })),
      },
    },
    crud: {
      insert: mock(() => Promise.resolve({ success: true, data: { _id: "mock-id" } })),
      insertMany: mock(() => Promise.resolve({ success: true, data: [] })),
      update: mock(() => Promise.resolve({ success: true })),
      updateMany: mock(() => Promise.resolve({ success: true })),
      findOne: mock(() => Promise.resolve({ success: true, data: null })),
      findMany: mock(() => Promise.resolve({ success: true, data: [] })),
      findPage: mock(() =>
        Promise.resolve({
          success: true,
          data: { items: [], hasMore: false, pageSize: 50 },
        }),
      ),
      delete: mock(() => Promise.resolve({ success: true })),
      deleteMany: mock(() => Promise.resolve({ success: true })),
      upsert: mock(() => Promise.resolve({ success: true })),
      upsertMany: mock(() => Promise.resolve({ success: true })),
      count: mock(() => Promise.resolve({ success: true, data: 0 })),
      exists: mock(() => Promise.resolve({ success: true, data: true })),
    },
    media: {
      files: {
        upload: mock(() => Promise.resolve({ success: true, data: "test.jpg" })),
        delete: mock(() => Promise.resolve({ success: true })),
        deleteMany: mock(() => Promise.resolve({ success: true })),
        getByFolder: mock(() => Promise.resolve({ success: true, data: [] })),
        getByHash: mock(() => Promise.resolve({ success: true, data: null })),
      },
    },
    content: {
      nodes: {
        getStructure: mock(() => Promise.resolve({ success: true, data: [] })),
        create: mock(() => Promise.resolve({ success: true })),
        update: mock(() => Promise.resolve({ success: true })),
        delete: mock(() => Promise.resolve({ success: true })),
        deleteMany: mock(() => Promise.resolve({ success: true })),
        bulkUpdate: mock(() => Promise.resolve({ success: true })),
      },
      drafts: {
        getForContent: mock(() => Promise.resolve({ success: true, data: [] })),
      },
    },
    monitoring: {
      cache: {
        invalidateCategory: mock(() => Promise.resolve({ success: true })),
      },
    },
    collection: {
      getModel: mock(() => Promise.resolve({ _id: "mock_col", name: "mock_col", fields: [] })),
      createModel: mock(() => Promise.resolve({ success: true })),
      listSchemas: mock(() => Promise.resolve({ success: true, data: [] })),
    },
    batch: {
      execute: mock(() => Promise.resolve({ success: true, data: [] })),
    },
  };
  setGlobal("mockAuditLog", mockAuditLog);
  setGlobal("mockDbAdapter", mockDbAdapter);

  const dbMock = {
    dbAdapter: mockDbAdapter,
    auth: mockDbAdapter.auth,
    getDb: () => {
      if (process.env.VERBOSE_TESTS === "true") console.log("[setup.ts] dbMock.getDb called");
      return mockDbAdapter;
    },
    getAuth: () => mockDbAdapter.auth,
    getPrivateEnv: mock(
      () =>
        (globalThis as any).privateEnv ||
        (globalThis as any).__privateEnv || { DB_TYPE: "mongodb" },
    ),
    setPrivateEnv: mock((env: any) => {
      (globalThis as any).privateEnv = env;
    }),
    loadPrivateConfig: mock(() =>
      Promise.resolve(
        (globalThis as any).privateEnv ||
          (globalThis as any).__privateEnv || { DB_TYPE: "mongodb" },
      ),
    ),
    clearPrivateConfigCache: mock(() => {}),
    initializeWithConfig: mock(() => Promise.resolve({ status: "success" })),
    isDbConnected: mock(() => true),
    reinitializeSystem: mock(() => Promise.resolve({ status: "initialized" })),
    initConnection: mock(() => Promise.resolve()),
    getDbInitPromise: mock(() => Promise.resolve()),
    ensureFullInitialization: mock(() => Promise.resolve()),
    resetDbInitPromise: mock(() => {}),
    dbInitPromise: Promise.resolve(),
    collection: {
      getModel: mock(() =>
        Promise.resolve({
          _id: "mock_collection",
          name: "mock_collection",
          fields: [],
        }),
      ),
      createModel: mock(() => Promise.resolve({ success: true })),
      listSchemas: mock(() => Promise.resolve({ success: true, data: [] })),
    },
    batch: {
      execute: mock(() => Promise.resolve({ success: true, data: [] })),
    },
    crud: mockDbAdapter.crud,
    content: mockDbAdapter.content,
    media: mockDbAdapter.media,
    system: mockDbAdapter.system,
    monitoring: mockDbAdapter.monitoring,
    loadSettingsFromDB: mock(() => Promise.resolve(true)),
    isAuthReady: () => true,
  };
  const dbFactory = () => ({
    dbAdapter: mockDbAdapter,
    auth: mockDbAdapter.auth,
    getDb: dbMock.getDb,
    getAuth: dbMock.getAuth,
    getDbInitPromise: dbMock.getDbInitPromise,
    ensureFullInitialization: dbMock.ensureFullInitialization,
    getPrivateEnv: dbMock.getPrivateEnv,
    loadPrivateConfig: mock(() => Promise.resolve({})),
    reinitializeSystem: mock(() => Promise.resolve({})),
    resetDbInitPromise: mock(() => {}),
    dbInitPromise: Promise.resolve({}),
    isDbConnected: mock(() => true),
    shutdownSystem: mock(() => Promise.resolve()),
    default: dbMock,
  });

  {
    try {
      const dbPath = import.meta.resolve("@src/databases/db");
      mock.module(dbPath, dbFactory);
      mock.module(dbPath.replace(".ts", ""), dbFactory);
    } catch {
      /* ignore */
    }
    moduleMock("@src/databases/db", dbFactory);
    moduleMock("@databases/db", dbFactory);
  }

  setGlobal("auth", dbMock.auth);
  return { dbMock, mockMetricsService, mockAuditLog, mockDbAdapter, mockSecurityResponseService };
}
