/**
 * @file tests/unit/auth/auth-service-lifecycle.test.ts
 * @description Deep behavioral unit tests for Auth service lifecycle, user/session/token/API-key flows,
 * multi-tenant write scoping, lockout & audit handling, cache invalidations, and error branches.
 *
 * Features:
 * - Complete coverage of Auth class methods (user CRUD, sessions, tokens, roles, permissions, API keys)
 * - Multi-tenant scoping (`withAuthWriteScope`, `isMultiTenantEnabled`, system scope bypass)
 * - Privilege escalation stripping vs `allowPrivilegeEscalation` in `updateUserAttributes`
 * - Password strength validation, Argon2id hashing/verification helpers, and lockout recovery
 * - Session AMR elevation, permission bitmask persistence, device/max-session eviction, and rotation bypass
 * - Token lifecycle (create, update, validate, consume, rotate with adapter + fallback paths)
 * - Error-resilience checks for non-critical cache/audit/hook invalidations
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Auth,
  hashPassword,
  verifyDummyPassword,
  verifyPassword,
} from "@src/databases/auth/auth-service";
import { corePermissions } from "@src/databases/auth/core-permissions";
import { ADMIN_PERM_MASK } from "@src/databases/auth/permission-bitmask";
import { resetRevocationEpochs, isSessionRevoked } from "@src/databases/auth/revocation-epoch";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { PermissionAction, PermissionType } from "@src/databases/auth/permission-constants";
import {
  type ApiKey,
  type Permission,
  type Role,
  type Session,
  type SessionMetadata,
  type SessionStore,
  type Token,
  type User,
} from "@src/databases/auth/types";
import type { DatabaseAdapter, DatabaseId, ISODateString } from "@src/databases/db-interface";
import { dateToISODateString, nowISODateString } from "@utils/date";
import { DUMMY_ARGON2_HASH } from "@utils/security/crypto";

const cryptoSpies = vi.hoisted(() => ({
  verifyDummyPassword: vi.fn(),
}));

// Spy only on the dummy verifier: the helper-export test below still exercises
// the real Argon2id implementation (restored per test), while edge-path tests
// that merely need a `false` result do not pay two production-cost KDF runs.
vi.mock("@utils/security/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/security/crypto")>();
  return { ...actual, verifyDummyPassword: cryptoSpies.verifyDummyPassword };
});

const settingsState = vi.hoisted(() => ({
  multiTenant: false,
  passwordMinLength: 8 as number | null,
  sessionDevicePolicy: null as string | null,
  sessionTtlHours: null as number | null,
  sessionMaxPerUser: null as number | null,
}));

const boundarySpies = vi.hoisted(() => {
  const cacheMap = new Map<string, unknown>();
  return {
    cacheMap,
    cacheGet: vi.fn(async (key: string, tenantId?: string | null) => {
      return cacheMap.get(`${tenantId ?? "default"}:${key}`) ?? null;
    }),
    cacheSet: vi.fn(
      async (key: string, value: unknown, _ttl?: number, tenantId?: string | null) => {
        cacheMap.set(`${tenantId ?? "default"}:${key}`, value);
      },
    ),
    cacheDelete: vi.fn(async (key: string, tenantId?: string | null) => {
      cacheMap.delete(`${tenantId ?? "default"}:${key}`);
    }),
    cacheClearByTags: vi.fn(async () => {}),
    invalidateSessionCache: vi.fn(),
    invalidateTurboAuthForUser: vi.fn(),
    invalidateLayoutUserCache: vi.fn(async () => {}),
    invalidatePermissionCache: vi.fn(),
    auditLog: vi.fn(async () => {}),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => {
    if (key === "PASSWORD_MIN_LENGTH") return settingsState.passwordMinLength;
    if (key === "MULTI_TENANT") return settingsState.multiTenant;
    if (key === "SESSION_DEVICE_POLICY") return settingsState.sessionDevicePolicy;
    if (key === "SESSION_TTL_HOURS") return settingsState.sessionTtlHours;
    if (key === "SESSION_MAX_PER_USER") return settingsState.sessionMaxPerUser;
    return null;
  }),
  getPublicSettingSync: vi.fn(() => undefined),
  getPrivateSetting: vi.fn(async () => null),
  getPublicSetting: vi.fn(async () => null),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn(() => settingsState.multiTenant),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: boundarySpies.cacheGet,
    getSync: vi.fn(() => null),
    set: boundarySpies.cacheSet,
    delete: boundarySpies.cacheDelete,
    clearByTags: boundarySpies.cacheClearByTags,
    isNegativeHit: vi.fn(() => false),
    recordMiss: vi.fn(),
  },
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: boundarySpies.invalidateSessionCache,
}));

vi.mock("@src/databases/auth/turbo-auth-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/turbo-auth-cache")>();
  return {
    ...actual,
    invalidateTurboAuthForUser: boundarySpies.invalidateTurboAuthForUser,
  };
});

vi.mock("@utils/server/layout-caches.server", () => ({
  invalidateLayoutUserCache: boundarySpies.invalidateLayoutUserCache,
}));

vi.mock("@src/services/security/audit-service", () => ({
  AuditEventType: { USER_LOGIN_FAILED: "USER_LOGIN_FAILED" },
  auditLogService: {
    log: boundarySpies.auditLog,
  },
}));

vi.mock("@src/databases/auth/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/permissions")>();
  return {
    ...actual,
    invalidatePermissionCache: boundarySpies.invalidatePermissionCache,
  };
});

interface MockSessionStore {
  stored: Map<string, { user: User; expiration: ISODateString; metadata?: SessionMetadata }>;
  set: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  deletePattern: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  validateWithDB: ReturnType<typeof vi.fn>;
  updateSessionAmr: ReturnType<typeof vi.fn>;
  refreshSessionIssuedAt: ReturnType<typeof vi.fn>;
}

function createMockSessionStore(): MockSessionStore {
  const stored = new Map<
    string,
    { user: User; expiration: ISODateString; metadata?: SessionMetadata }
  >();
  return {
    stored,
    set: vi.fn(
      async (id: DatabaseId, user: User, expiration: ISODateString, metadata?: SessionMetadata) => {
        stored.set(String(id), { user, expiration, metadata });
      },
    ),
    get: vi.fn(async (id: DatabaseId) => stored.get(String(id))?.user ?? null),
    delete: vi.fn(async (id: DatabaseId) => {
      stored.delete(String(id));
    }),
    deletePattern: vi.fn(async () => 0),
    close: vi.fn(async () => {
      stored.clear();
    }),
    validateWithDB: vi.fn(async (id: DatabaseId, fn: (sid: DatabaseId) => Promise<User | null>) => {
      return stored.get(String(id))?.user ?? (await fn(id));
    }),
    updateSessionAmr: vi.fn(async () => {}),
    refreshSessionIssuedAt: vi.fn(async () => {}),
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  const now = nowISODateString();
  return {
    _id: "user-1" as DatabaseId,
    email: "alice@example.com",
    username: "alice",
    role: "editor",
    permissions: [],
    failedAttempts: 0,
    lockoutUntil: null,
    blocked: false,
    isAdmin: false,
    is2FAEnabled: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRole(overrides: Partial<Role> = {}): Role {
  return {
    _id: "editor" as DatabaseId,
    name: "Editor",
    permissions: ["collection:read", "collection:create"],
    isAdmin: false,
    ...overrides,
  };
}

interface MockAuthAdapter {
  createUserAndSession: ReturnType<typeof vi.fn>;
  deleteUserAndSessions: ReturnType<typeof vi.fn>;
  blockUsers: ReturnType<typeof vi.fn>;
  unblockUsers: ReturnType<typeof vi.fn>;
  createUser: ReturnType<typeof vi.fn>;
  getUserById: ReturnType<typeof vi.fn>;
  getUserByEmail: ReturnType<typeof vi.fn>;
  updateUserAttributes: ReturnType<typeof vi.fn>;
  deleteUser: ReturnType<typeof vi.fn>;
  getAllUsers: ReturnType<typeof vi.fn>;
  getUserCount: ReturnType<typeof vi.fn>;
  createSession: ReturnType<typeof vi.fn>;
  validateSession: ReturnType<typeof vi.fn>;
  deleteSession: ReturnType<typeof vi.fn>;
  getSessionTokenData: ReturnType<typeof vi.fn>;
  getActiveSessions: ReturnType<typeof vi.fn>;
  getAllActiveSessions: ReturnType<typeof vi.fn>;
  invalidateAllUserSessions: ReturnType<typeof vi.fn>;
  getAllRoles: ReturnType<typeof vi.fn>;
  getAllTokens: ReturnType<typeof vi.fn>;
  createToken: ReturnType<typeof vi.fn>;
  updateToken: ReturnType<typeof vi.fn>;
  deleteTokens: ReturnType<typeof vi.fn>;
  blockTokens: ReturnType<typeof vi.fn>;
  unblockTokens: ReturnType<typeof vi.fn>;
  getTokenByValue: ReturnType<typeof vi.fn>;
  validateToken: ReturnType<typeof vi.fn>;
  consumeToken: ReturnType<typeof vi.fn>;
  rotateToken?: ReturnType<typeof vi.fn>;
  updateSession?: ReturnType<typeof vi.fn>;
  createApiKey: ReturnType<typeof vi.fn>;
  getApiKey: ReturnType<typeof vi.fn>;
  getApiKeyById: ReturnType<typeof vi.fn>;
  listApiKeys: ReturnType<typeof vi.fn>;
  revokeApiKey: ReturnType<typeof vi.fn>;
  updateApiKeyUsage: ReturnType<typeof vi.fn>;
}

function createHarness() {
  const user = makeUser();
  const futureExp = dateToISODateString(new Date(Date.now() + 3_600_000));
  const session: Session = {
    _id: "sess-1" as DatabaseId,
    user_id: user._id,
    expires: futureExp,
    tenantId: null,
  };

  const authAdapter: MockAuthAdapter = {
    createUserAndSession: vi.fn(
      async (
        userData: Partial<User>,
        sessionData: { expires: ISODateString; tenantId?: DatabaseId | null },
      ) => ({
        success: true,
        data: {
          user: makeUser({ ...userData, _id: "new-user" as DatabaseId }),
          session: {
            _id: "new-sess" as DatabaseId,
            user_id: "new-user" as DatabaseId,
            expires: sessionData.expires,
            tenantId: sessionData.tenantId ?? null,
          },
        },
      }),
    ),
    deleteUserAndSessions: vi.fn(async () => ({
      success: true,
      data: { deletedUser: true, deletedSessionCount: 3 },
    })),
    blockUsers: vi.fn(async (ids: DatabaseId[]) => ({
      success: true,
      data: { modifiedCount: ids.length },
    })),
    unblockUsers: vi.fn(async (ids: DatabaseId[]) => ({
      success: true,
      data: { modifiedCount: ids.length },
    })),
    createUser: vi.fn(async (data: Partial<User>) => ({
      success: true,
      data: makeUser({ ...data, _id: "created-user-1" as DatabaseId }),
    })),
    getUserById: vi.fn(async () => ({ success: true, data: user })),
    getUserByEmail: vi.fn(async () => ({ success: true, data: user })),
    updateUserAttributes: vi.fn(async (_id: DatabaseId, updates: Partial<User>) => ({
      success: true,
      data: { ...user, ...updates },
    })),
    deleteUser: vi.fn(async () => ({ success: true, data: true })),
    getAllUsers: vi.fn(async () => ({ success: true, data: [user] })),
    getUserCount: vi.fn(async () => ({ success: true, data: 7 })),
    createSession: vi.fn(
      async (data: {
        user_id: DatabaseId;
        expires: ISODateString;
        tenantId?: DatabaseId | null;
      }) => ({
        success: true,
        data: {
          ...session,
          user_id: data.user_id,
          expires: data.expires,
          tenantId: data.tenantId ?? null,
        },
      }),
    ),
    validateSession: vi.fn(async () => ({ success: true, data: user })),
    deleteSession: vi.fn(async () => ({ success: true })),
    getSessionTokenData: vi.fn(async () => ({
      success: true,
      data: {
        expiresAt: futureExp,
        expires: futureExp,
        user_id: user._id,
        tenantId: "tenant-1" as DatabaseId,
      },
    })),
    getActiveSessions: vi.fn(async () => ({ success: true, data: [] })),
    getAllActiveSessions: vi.fn(async () => ({ success: true, data: [session] })),
    invalidateAllUserSessions: vi.fn(async () => ({ success: true, data: [] })),
    getAllRoles: vi.fn(async () => [makeRole()]),
    getAllTokens: vi.fn(async () => ({ success: true, data: [] })),
    createToken: vi.fn(async () => ({ success: true, data: "tok-created-123" })),
    updateToken: vi.fn(async (id: DatabaseId, patch: Partial<Token>) => ({
      success: true,
      data: {
        _id: id,
        token: "tok-1",
        email: user.email,
        type: "access",
        user_id: user._id,
        expires: futureExp,
        ...patch,
      },
    })),
    deleteTokens: vi.fn(async (ids: DatabaseId[]) => ({
      success: true,
      data: { deletedCount: ids.length },
    })),
    blockTokens: vi.fn(async (ids: DatabaseId[]) => ({
      success: true,
      data: { modifiedCount: ids.length },
    })),
    unblockTokens: vi.fn(async (ids: DatabaseId[]) => ({
      success: true,
      data: { modifiedCount: ids.length },
    })),
    getTokenByValue: vi.fn(async (token: string) => ({
      success: true,
      data: {
        _id: "tok-id-1" as DatabaseId,
        token,
        email: user.email,
        type: "invite-token",
        user_id: user._id,
        expires: futureExp,
      },
    })),
    validateToken: vi.fn(async () => ({
      success: true,
      data: { success: true, message: "Token valid", details: { _id: "tok-id-1" } },
    })),
    consumeToken: vi.fn(async () => ({
      success: true,
      data: { status: true, message: "Consumed", code: "OK" },
    })),
    rotateToken: vi.fn(async () => ({ success: true, data: "tok-rotated-999" })),
    updateSession: vi.fn(async () => ({ success: true })),
    createApiKey: vi.fn(async (data: Partial<ApiKey>) => ({
      success: true,
      data: {
        _id: "key-1" as DatabaseId,
        name: data.name ?? "Frontend Key",
        prefix: "sck_12345678",
        hash: "hmac-hash-1",
        revoked: false,
        scopes: ["content:read"],
        permissions: [],
        usageCount: 0,
        userId: user._id,
        createdAt: nowISODateString(),
      },
    })),
    getApiKey: vi.fn(async () => ({ success: true, data: null })),
    getApiKeyById: vi.fn(async () => ({
      success: true,
      data: {
        _id: "key-1" as DatabaseId,
        hash: "hmac-hash-1",
        name: "Frontend Key",
        prefix: "sck_12345678",
        revoked: false,
        scopes: ["content:read"],
        permissions: [],
        usageCount: 2,
        userId: user._id,
        createdAt: nowISODateString(),
      },
    })),
    listApiKeys: vi.fn(async () => ({ success: true, data: [] })),
    revokeApiKey: vi.fn(async () => ({ success: true, data: undefined })),
    updateApiKeyUsage: vi.fn(async () => ({ success: true, data: undefined })),
  };

  const sessionStore = createMockSessionStore();
  const db = { auth: authAdapter } as unknown as DatabaseAdapter;
  const auth = new Auth(db, sessionStore as unknown as SessionStore);

  return { auth, authAdapter, sessionStore, user, session, futureExp };
}

describe("Auth service lifecycle & full method surface", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalTestMode = process.env.TEST_MODE;
  let validPasswordHash: string;
  let actualCrypto: typeof import("@utils/security/crypto");

  // Shared fixture for tests that only need a usable stored credential; the
  // hashing contract itself is asserted by the dedicated Argon2 helper test below.
  beforeAll(async () => {
    validPasswordHash = await hashPassword("ValidPass1!");
    actualCrypto =
      await vi.importActual<typeof import("@utils/security/crypto")>("@utils/security/crypto");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    cryptoSpies.verifyDummyPassword.mockReset();
    cryptoSpies.verifyDummyPassword.mockImplementation(actualCrypto.verifyDummyPassword);
    boundarySpies.cacheMap.clear();
    resetRevocationEpochs();
    settingsState.multiTenant = false;
    settingsState.passwordMinLength = 8;
    settingsState.sessionDevicePolicy = null;
    settingsState.sessionTtlHours = null;
    settingsState.sessionMaxPerUser = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
    resetRevocationEpochs();
  });

  describe("interface access, permissions registry, and bulk user actions", () => {
    it("exposes underlying adapter via authInterface getter", () => {
      const { auth, authAdapter } = createHarness();
      expect(auth.authInterface).toBe(authAdapter);
    });

    it("delegates deleteUserAndSessions, blockUsers, and unblockUsers with tenant options", async () => {
      const { auth, authAdapter } = createHarness();
      const tenantId = "tenant-a" as DatabaseId;

      const delRes = await auth.deleteUserAndSessions("u1" as DatabaseId, tenantId);
      expect(delRes).toEqual({
        success: true,
        data: { deletedUser: true, deletedSessionCount: 3 },
      });
      expect(authAdapter.deleteUserAndSessions).toHaveBeenCalledWith("u1", { tenantId });

      const blockRes = await auth.blockUsers(["u1", "u2"] as DatabaseId[], { tenantId });
      expect(blockRes).toEqual({ success: true, data: { modifiedCount: 2 } });
      expect(authAdapter.blockUsers).toHaveBeenCalledWith(["u1", "u2"], { tenantId });

      const unblockRes = await auth.unblockUsers(["u1"] as DatabaseId[], { tenantId });
      expect(unblockRes).toEqual({ success: true, data: { modifiedCount: 1 } });
      expect(authAdapter.unblockUsers).toHaveBeenCalledWith(["u1"], { tenantId });
    });

    it("manages instance permissions and deduplicates addPermission by _id", () => {
      const { auth } = createHarness();
      const initialCount = auth.getPermissions().length;
      expect(initialCount).toBe(corePermissions.length);

      const customPerm: Permission = {
        _id: "plugin:custom:read" as DatabaseId,
        name: "Custom Read",
        action: PermissionAction.READ,
        type: PermissionType.PLUGIN,
      };
      auth.addPermission(customPerm);
      expect(auth.getPermissions()).toHaveLength(initialCount + 1);
      expect(auth.getPermissions().at(-1)).toEqual(customPerm);

      // Adding duplicate _id is a no-op
      auth.addPermission({ ...customPerm, name: "Duplicate" });
      expect(auth.getPermissions()).toHaveLength(initialCount + 1);
      // Global corePermissions array remains untouched
      expect(corePermissions).toHaveLength(initialCount);
    });
  });

  describe("createUserAndSession & withAuthWriteScope", () => {
    it("normalizes email, validates & hashes password, and derives tenantId from sessionData", async () => {
      const { auth, authAdapter, futureExp } = createHarness();
      const res = await auth.createUserAndSession(
        { email: "  Bob@Example.COM ", password: "StrongPass1!", tenantId: "t-user" as DatabaseId },
        { expires: futureExp, tenantId: "t-session" as DatabaseId },
      );

      expect(res.success).toBe(true);
      const [passedUser, passedSession, passedOpts] =
        authAdapter.createUserAndSession.mock.calls[0];
      expect(passedUser.email).toBe("bob@example.com");
      expect(passedUser.password).toMatch(/^\$argon2/);
      expect(passedSession.expires).toBe(futureExp);
      expect(passedOpts).toEqual({ tenantId: "t-session" });
    });

    it("falls back to userData.tenantId when sessionData.tenantId is empty/missing and preserves explicit options or systemScope", async () => {
      const { auth, authAdapter, futureExp } = createHarness();

      // 1. Falls back to userData.tenantId when sessionData.tenantId is ""
      await auth.createUserAndSession(
        { email: "u1@example.com", tenantId: "t-from-user" as DatabaseId },
        { expires: futureExp, tenantId: "" as DatabaseId },
      );
      expect(authAdapter.createUserAndSession.mock.calls[0][2]).toEqual({
        tenantId: "t-from-user",
      });

      // 2. Preserves explicit options.tenantId over sessionData/userData
      await auth.createUserAndSession(
        { tenantId: "t-from-user" as DatabaseId },
        { expires: futureExp, tenantId: "t-from-session" as DatabaseId },
        { tenantId: "t-explicit" as DatabaseId },
      );
      expect(authAdapter.createUserAndSession.mock.calls[1][2]).toEqual({ tenantId: "t-explicit" });

      // 3. Leaves branded systemScope unchanged without copying tenantId
      const sysOpts = withSystemScope("seed");
      await auth.createUserAndSession(
        { email: "sys@example.com", tenantId: "t-user" as DatabaseId },
        { expires: futureExp, tenantId: "t-sess" as DatabaseId },
        sysOpts,
      );
      expect(authAdapter.createUserAndSession.mock.calls[2][2]).toBe(sysOpts);

      // 4. Leaves missing scope missing when neither user nor session provides tenantId
      await auth.createUserAndSession({}, { expires: futureExp }, {});
      expect(authAdapter.createUserAndSession.mock.calls[3][2]).toEqual({});
    });

    it("throws Error with adapter message or fallback message on failure and weak password", async () => {
      const { auth, authAdapter, futureExp } = createHarness();

      // Weak password rejects before touching the adapter and surfaces the strength message
      await expect(
        auth.createUserAndSession(
          { email: "w@example.com", password: "weak" },
          { expires: futureExp },
        ),
      ).rejects.toThrow("Password must be at least 8 characters long.");
      expect(authAdapter.createUserAndSession).not.toHaveBeenCalled();

      // Adapter Error message preserved
      authAdapter.createUserAndSession.mockRejectedValueOnce(
        new Error("Unique constraint violated"),
      );
      await expect(
        auth.createUserAndSession({ email: "dup@example.com" }, { expires: futureExp }),
      ).rejects.toThrow("Unique constraint violated");

      // Adapter rejection without message uses fallback
      authAdapter.createUserAndSession.mockRejectedValueOnce({});
      await expect(
        auth.createUserAndSession({ email: "err@example.com" }, { expires: futureExp }),
      ).rejects.toThrow("Failed to create user and session");
    });
  });

  describe("createUser, lookups, updateUser, deleteUser, listing, and counts", () => {
    it("supports OAuth and SAML user creation without password and merges preferences.auth", async () => {
      const { auth, authAdapter } = createHarness();

      const oauthUser = await auth.createUser(
        {
          email: "  OAuth@Example.COM ",
          preferences: { auth: { passkeyEnabled: true } },
        },
        true,
      );
      expect(oauthUser._id).toBe("created-user-1");
      const oauthPayload = authAdapter.createUser.mock.calls[0][0];
      expect(oauthPayload.email).toBe("oauth@example.com");
      expect(oauthPayload.role).toBe("user");
      expect(oauthPayload.password).toBeUndefined();
      expect(oauthPayload.preferences).toEqual({
        auth: { passkeyEnabled: true, oauthEnabled: true },
      });

      const samlUser = await auth.createUser({
        email: "saml@example.com",
        samlId: "saml-nameid-123",
        role: "editor",
      });
      expect(samlUser._id).toBe("created-user-1");
      expect(authAdapter.createUser.mock.calls[1][0].password).toBeUndefined();
    });

    it("enforces email/credential requirement, multi-tenant tenantId gate, and adapter failure checks", async () => {
      const { auth, authAdapter } = createHarness();

      // Missing credentials when not OAuth/SAML
      await expect(auth.createUser({ email: "nopass@example.com" })).rejects.toMatchObject({
        status: 500,
      });

      // Multi-tenant enabled: non-admin without tenantId rejected
      settingsState.multiTenant = true;
      await expect(
        auth.createUser({ email: "mt@example.com", password: "ValidPass1!", role: "editor" }),
      ).rejects.toMatchObject({ status: 500 });

      // Multi-tenant enabled: admin without tenantId allowed
      const adminCreated = await auth.createUser({
        email: "admin@example.com",
        password: "ValidPass1!",
        role: "admin",
        isAdmin: true,
      });
      expect(adminCreated._id).toBe("created-user-1");

      // Adapter returning failure / missing _id rejects
      authAdapter.createUser.mockResolvedValueOnce({ success: false, data: null });
      await expect(
        auth.createUser({
          email: "fail@example.com",
          password: "ValidPass1!",
          tenantId: "t1" as DatabaseId,
        }),
      ).rejects.toMatchObject({ status: 500 });
    });

    it("handles wrapped DatabaseResult, raw User, null, and failure results in getUserById and getUserByEmail", async () => {
      const { auth, authAdapter, user } = createHarness();

      // getUserById: wrapped success -> User
      expect(await auth.getUserById(user._id)).toEqual(user);
      // wrapped failure -> null
      authAdapter.getUserById.mockResolvedValueOnce({ success: false, data: null });
      expect(await auth.getUserById(user._id)).toBeNull();
      // raw User object -> User
      authAdapter.getUserById.mockResolvedValueOnce(user);
      expect(await auth.getUserById(user._id)).toEqual(user);
      // raw undefined -> null
      authAdapter.getUserById.mockResolvedValueOnce(undefined);
      expect(await auth.getUserById(user._id)).toBeNull();

      // getUserByEmail: wrapped success -> User
      expect(await auth.getUserByEmail({ email: user.email })).toEqual(user);
      // wrapped success without data key -> null
      authAdapter.getUserByEmail.mockResolvedValueOnce({ success: true });
      expect(await auth.getUserByEmail({ email: user.email })).toBeNull();
      // wrapped failure -> null
      authAdapter.getUserByEmail.mockResolvedValueOnce({ success: false });
      expect(await auth.getUserByEmail({ email: user.email })).toBeNull();
      // raw User -> User
      authAdapter.getUserByEmail.mockResolvedValueOnce(user);
      expect(await auth.getUserByEmail({ email: user.email })).toEqual(user);
      // raw null -> null
      authAdapter.getUserByEmail.mockResolvedValueOnce(null);
      expect(await auth.getUserByEmail({ email: user.email })).toBeNull();
    });

    it("resolves users via getUserBySamlId and checkUser (samlId, email, user_id, empty)", async () => {
      const { auth, authAdapter } = createHarness();
      const samlUser = makeUser({
        _id: "u-saml" as DatabaseId,
        samlId: "idp-abc",
        email: "s@corp.test",
      });
      authAdapter.getAllUsers.mockResolvedValue({ success: true, data: [makeUser(), samlUser] });

      expect(await auth.getUserBySamlId("idp-abc", { tenantId: "t1" as DatabaseId })).toEqual(
        samlUser,
      );
      expect(await auth.getUserBySamlId("missing-idp")).toBeNull();

      authAdapter.getAllUsers.mockResolvedValueOnce({ success: false, data: [] });
      expect(await auth.getUserBySamlId("idp-abc")).toBeNull();

      // checkUser by email
      expect(
        await auth.checkUser({ email: "alice@example.com", tenantId: "t1" as DatabaseId }),
      ).toMatchObject({
        _id: "user-1",
      });
      authAdapter.getUserByEmail.mockResolvedValueOnce({ success: false, data: null });
      expect(await auth.checkUser({ email: "missing@example.com" })).toBeNull();

      // checkUser by user_id
      expect(
        await auth.checkUser({ user_id: "user-1" as DatabaseId, tenantId: "t1" as DatabaseId }),
      ).toMatchObject({
        _id: "user-1",
      });
      authAdapter.getUserById.mockResolvedValueOnce({ success: false, data: null });
      expect(await auth.checkUser({ user_id: "missing" as DatabaseId })).toBeNull();

      // checkUser with no lookup fields
      expect(await auth.checkUser({})).toBeNull();
    });

    it("hashes password on updateUser, invalidates permission & turbo caches, and survives invalidation throws", async () => {
      const { auth, authAdapter, user } = createHarness();

      await auth.updateUser(user._id, { password: "NewStrong1!", username: "alice-v2" });
      const updatedPatch = authAdapter.updateUserAttributes.mock.calls[0][1];
      expect(updatedPatch.password).toMatch(/^\$argon2/);
      expect(updatedPatch.username).toBe("alice-v2");
      expect(boundarySpies.invalidatePermissionCache).toHaveBeenCalledWith(user._id);
      expect(boundarySpies.invalidateTurboAuthForUser).toHaveBeenCalledWith(user._id);

      // Non-critical cache invalidation failures must not fail updateUser
      boundarySpies.invalidatePermissionCache.mockImplementationOnce(() => {
        throw new Error("perm cache boom");
      });
      boundarySpies.invalidateTurboAuthForUser.mockImplementationOnce(() => {
        throw new Error("turbo boom");
      });
      await expect(auth.updateUser(user._id, { username: "alice-v3" })).resolves.toBeUndefined();

      // Adapter failure throws 500
      authAdapter.updateUserAttributes.mockResolvedValueOnce({ success: false });
      await expect(auth.updateUser(user._id, { username: "x" })).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to update user" },
      });
    });

    it("deletes user, clears ID & email caches, invalidates turbo auth & active session caches", async () => {
      const { auth, authAdapter, user, futureExp } = createHarness();
      const tenantId = "tenant-del" as DatabaseId;
      authAdapter.getActiveSessions.mockResolvedValueOnce({
        success: true,
        data: [
          { _id: "s-active-1" as DatabaseId, user_id: user._id, expires: futureExp },
          { _id: "s-active-2" as DatabaseId, user_id: user._id, expires: futureExp },
        ],
      });

      await auth.deleteUser(user._id, { tenantId });

      expect(authAdapter.deleteUser).toHaveBeenCalledWith(user._id, { tenantId });
      expect(boundarySpies.cacheDelete).toHaveBeenCalledWith(`user:id:${user._id}`, tenantId);
      expect(boundarySpies.cacheDelete).toHaveBeenCalledWith(
        "user:email:alice@example.com",
        tenantId,
      );
      expect(boundarySpies.invalidateTurboAuthForUser).toHaveBeenCalledWith(user._id);
      expect(boundarySpies.invalidateSessionCache).toHaveBeenCalledWith("s-active-1", tenantId);
      expect(boundarySpies.invalidateSessionCache).toHaveBeenCalledWith("s-active-2", tenantId);

      // Handles missing pre-fetched user (skips email cache delete) + non-critical cleanup throws
      authAdapter.getUserById.mockResolvedValueOnce({ success: true, data: null });
      boundarySpies.invalidateTurboAuthForUser.mockImplementationOnce(() => {
        throw new Error("turbo error");
      });
      authAdapter.getActiveSessions.mockRejectedValueOnce(new Error("sessions read error"));
      boundarySpies.cacheDelete.mockClear();
      await expect(auth.deleteUser("u-gone" as DatabaseId)).resolves.toBeUndefined();
      expect(boundarySpies.cacheDelete).toHaveBeenCalledTimes(1);
      expect(boundarySpies.cacheDelete).toHaveBeenCalledWith("user:id:u-gone", undefined);

      // Adapter failure throws 500
      authAdapter.deleteUser.mockResolvedValueOnce({ success: false });
      await expect(auth.deleteUser(user._id)).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to delete user" },
      });
    });

    it("returns users array or [] for getAllUsers, and exact count or -1 for getUserCount", async () => {
      const { auth, authAdapter, user } = createHarness();

      expect(await auth.getAllUsers({ limit: 10 })).toEqual([user]);
      authAdapter.getAllUsers.mockResolvedValueOnce({ success: false, data: [] });
      expect(await auth.getAllUsers()).toEqual([]);

      expect(await auth.getUserCount({ tenantId: "t1" as DatabaseId })).toBe(7);
      authAdapter.getUserCount.mockResolvedValueOnce({ success: true, data: 0 });
      expect(await auth.getUserCount()).toBe(0);
      // Failed count MUST return -1 (unknown), never 0
      authAdapter.getUserCount.mockResolvedValueOnce({ success: false, data: 0 });
      expect(await auth.getUserCount()).toBe(-1);
    });
  });

  describe("createSession, permMask, device/cap eviction, updateSessionAmr, and session ops", () => {
    it("computes ADMIN_PERM_MASK for admins, role mask for editors, and leaves permMask undefined if getAllRoles throws", async () => {
      const { auth, authAdapter, sessionStore, futureExp } = createHarness();

      // 1. Admin user -> ADMIN_PERM_MASK
      const adminUser = makeUser({
        _id: "admin-1" as DatabaseId,
        role: "admin",
        isAdmin: true,
        is2FAEnabled: true,
      });
      authAdapter.getUserById.mockResolvedValueOnce({ success: true, data: adminUser });
      const adminSession = await auth.createSession({ user_id: adminUser._id, expires: futureExp });
      expect(adminSession.permMask).toBe("0x" + ADMIN_PERM_MASK.toString(16));
      // Enrollment (`is2FAEnabled`) must never fabricate an MFA claim.
      expect(sessionStore.set.mock.calls[0][3]).toMatchObject({
        amr: ["pwd"],
        permMask: "0x" + ADMIN_PERM_MASK.toString(16),
      });
      expect(sessionStore.set.mock.calls[0][3]).not.toHaveProperty("mfaVerifiedAt");
      expect(authAdapter.createSession.mock.calls[0][0]).toMatchObject({ amr: ["pwd"] });

      // 2. Non-admin editor -> computed from getAllRoles
      const editorSession = await auth.createSession({
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
        amr: ["pwd", "mfa"],
      });
      expect(editorSession.permMask).toMatch(/^0x[0-9a-f]+$/);
      expect(editorSession.permMask).not.toBe("0x0");
      expect(sessionStore.set.mock.calls[1][3]?.mfaVerifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      // Explicit MFA AMR is normalized and persisted through the adapter too.
      expect(authAdapter.createSession.mock.calls[1][0]).toMatchObject({
        amr: ["pwd", "mfa"],
        mfaVerifiedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
      expect(editorSession.amr).toEqual(["pwd", "mfa"]);

      // 3. getAllRoles failure -> permMask left undefined (never persisted as 0x0)
      authAdapter.getAllRoles.mockRejectedValueOnce(new Error("roles table unavailable"));
      const fallbackSession = await auth.createSession({
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
      });
      expect(fallbackSession.permMask).toBeUndefined();
      expect(sessionStore.set.mock.calls[2][3]).not.toHaveProperty("permMask");

      // 4. Explicit string and bigint permMask passed in sessionData
      const rawSession = {
        _id: "raw-sess" as DatabaseId,
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
      };
      authAdapter.createSession.mockResolvedValueOnce(rawSession);
      authAdapter.getUserById.mockResolvedValueOnce(makeUser());
      const strMaskSess = await auth.createSession({
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
        ...({ permMask: "0x2a" } as Record<string, unknown>),
      });
      expect(strMaskSess.permMask).toBe("0x2a");
    });

    it("throws 500 when session creation fails or user cannot be loaded", async () => {
      const { auth, authAdapter, futureExp } = createHarness();

      authAdapter.createSession.mockResolvedValueOnce({ success: false, data: null });
      await expect(
        auth.createSession({ user_id: "user-1" as DatabaseId, expires: futureExp }),
      ).rejects.toMatchObject({
        status: 500,
        body: { message: "Session creation failed" },
      });

      authAdapter.createSession.mockResolvedValueOnce(null);
      await expect(
        auth.createSession({ user_id: "user-1" as DatabaseId, expires: futureExp }),
      ).rejects.toMatchObject({
        status: 500,
        body: { message: "Session creation failed" },
      });

      authAdapter.getUserById.mockResolvedValueOnce({ success: false, data: null });
      await expect(
        auth.createSession({ user_id: "missing" as DatabaseId, expires: futureExp }),
      ).rejects.toMatchObject({
        status: 500,
        body: { message: "User not found for session" },
      });
    });

    it("bypasses eviction when isRotation=true and handles deviceId eviction & eviction errors gracefully", async () => {
      const { auth, authAdapter, sessionStore, futureExp } = createHarness();
      settingsState.sessionDevicePolicy = "single-per-device";
      settingsState.sessionMaxPerUser = 1;

      // Rotation bypasses both device policy and max-session cap
      await auth.createSession({
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
        deviceId: "dev-1",
        isRotation: true,
      });
      expect(authAdapter.getActiveSessions).not.toHaveBeenCalled();

      // DeviceId match evicts matching session, skips self and rotated, survives delete rejections
      authAdapter.getActiveSessions.mockResolvedValue({
        success: true,
        data: [
          {
            _id: "sess-1" as DatabaseId,
            user_id: "user-1" as DatabaseId,
            deviceId: "dev-1",
            rotated: false,
          },
          {
            _id: "sess-same-dev" as DatabaseId,
            user_id: "user-1" as DatabaseId,
            deviceId: "dev-1",
            rotated: false,
          },
          {
            _id: "sess-other-dev" as DatabaseId,
            user_id: "user-1" as DatabaseId,
            deviceId: "dev-2",
            rotated: false,
          },
        ],
      });
      authAdapter.deleteSession.mockRejectedValueOnce(new Error("db delete hiccup"));
      sessionStore.delete.mockRejectedValueOnce(new Error("store delete hiccup"));
      settingsState.sessionMaxPerUser = 0;

      const created = await auth.createSession({
        user_id: "user-1" as DatabaseId,
        expires: futureExp,
        deviceId: "dev-1",
      });
      expect(created._id).toBe("sess-1");
      expect(authAdapter.deleteSession).toHaveBeenCalledWith("sess-same-dev", undefined);
      expect(authAdapter.deleteSession).not.toHaveBeenCalledWith("sess-1", undefined);
      expect(authAdapter.deleteSession).not.toHaveBeenCalledWith("sess-other-dev", undefined);

      // Eviction errors when getActiveSessions throws are swallowed (best-effort)
      settingsState.sessionMaxPerUser = 1;
      authAdapter.getActiveSessions.mockRejectedValue(new Error("transient outage"));
      await expect(
        auth.createSession({
          user_id: "user-1" as DatabaseId,
          expires: futureExp,
          deviceId: "dev-1",
        }),
      ).resolves.toMatchObject({ _id: "sess-1" });
    });

    it("updates session AMR on adapter, sessionStore, and invalidates cache — including optional method absence", async () => {
      const { auth, authAdapter, sessionStore, user } = createHarness();

      // 1. Elevate to MFA -> sets mfaVerifiedAt, patches DB, updates store + store.updateSessionAmr, invalidates cache
      await auth.updateSessionAmr("sess-1" as DatabaseId, ["pwd", "mfa"]);
      expect(authAdapter.updateSession).toHaveBeenCalledWith(
        "sess-1",
        expect.objectContaining({ amr: ["pwd", "mfa"], mfaVerifiedAt: expect.any(String) }),
        undefined,
      );
      expect(sessionStore.set).toHaveBeenCalledWith(
        "sess-1",
        user,
        expect.any(String),
        expect.objectContaining({ amr: ["pwd", "mfa"], mfaVerifiedAt: expect.any(String) }),
      );
      expect(sessionStore.updateSessionAmr).toHaveBeenCalledWith(
        "sess-1",
        ["pwd", "mfa"],
        expect.any(String),
      );
      expect(boundarySpies.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "tenant-1");

      // 2. Non-MFA AMR + updateSession rejection + missing user -> still invalidates cache cleanly
      authAdapter.updateSession!.mockRejectedValueOnce(new Error("patch unsupported"));
      authAdapter.getUserById.mockResolvedValueOnce({ success: true, data: null });
      sessionStore.set.mockClear();
      await auth.updateSessionAmr("sess-1" as DatabaseId, ["pwd", "trusted_device"], {
        tenantId: "t-override" as DatabaseId,
      });
      expect(sessionStore.set).not.toHaveBeenCalled();
      expect(boundarySpies.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "t-override");

      // 3. Missing session token data -> no-op
      boundarySpies.invalidateSessionCache.mockClear();
      authAdapter.getSessionTokenData.mockResolvedValueOnce({ success: false, data: null });
      await auth.updateSessionAmr("sess-missing" as DatabaseId, ["pwd", "mfa"]);
      expect(boundarySpies.invalidateSessionCache).not.toHaveBeenCalled();
    });

    it("handles validateSession, destroySession, logOut, getSessionTokenData, getActiveSessions, getAllActiveSessions", async () => {
      const { auth, authAdapter, sessionStore, user, session } = createHarness();

      expect(await auth.validateSession("sess-1" as DatabaseId)).toEqual(user);
      authAdapter.validateSession.mockResolvedValueOnce({ success: false, data: null });
      expect(await auth.validateSession("sess-bad" as DatabaseId)).toBeNull();

      await auth.logOut("sess-1" as DatabaseId);
      expect(authAdapter.deleteSession).toHaveBeenCalledWith("sess-1", undefined);
      expect(sessionStore.delete).toHaveBeenCalledWith("sess-1");

      expect(await auth.getSessionTokenData("sess-1" as DatabaseId)).toMatchObject({
        user_id: user._id,
      });
      authAdapter.getSessionTokenData.mockResolvedValueOnce({ success: false, data: null });
      expect(await auth.getSessionTokenData("sess-bad" as DatabaseId)).toBeNull();

      // getActiveSessions: success, adapter failure, thrown Error, thrown non-Error
      authAdapter.getActiveSessions.mockResolvedValueOnce({ success: true, data: [session] });
      expect(await auth.getActiveSessions(user._id)).toEqual({ success: true, data: [session] });

      authAdapter.getActiveSessions.mockResolvedValueOnce({ success: false, data: [] });
      expect(await auth.getActiveSessions(user._id)).toEqual({
        success: false,
        data: [],
        message: "Failed to retrieve active sessions",
      });

      authAdapter.getActiveSessions.mockRejectedValueOnce(new Error("DB timeout"));
      expect(await auth.getActiveSessions(user._id)).toEqual({
        success: false,
        data: [],
        message: "DB timeout",
      });

      authAdapter.getActiveSessions.mockRejectedValueOnce({});
      expect(await auth.getActiveSessions(user._id)).toEqual({
        success: false,
        data: [],
        message: "Unknown error",
      });

      // getAllActiveSessions: success, failure, thrown Error, thrown non-Error
      expect(await auth.getAllActiveSessions()).toEqual({ success: true, data: [session] });

      authAdapter.getAllActiveSessions.mockResolvedValueOnce({ success: false, data: [] });
      expect(await auth.getAllActiveSessions()).toEqual({
        success: false,
        data: [],
        message: "Failed to retrieve all active sessions",
      });

      authAdapter.getAllActiveSessions.mockRejectedValueOnce(new Error("Pool exhausted"));
      expect(await auth.getAllActiveSessions()).toEqual({
        success: false,
        data: [],
        message: "Pool exhausted",
      });

      authAdapter.getAllActiveSessions.mockRejectedValueOnce({});
      expect(await auth.getAllActiveSessions()).toEqual({
        success: false,
        data: [],
        message: "Unknown error",
      });
    });

    it("invalidates all user sessions except currentSessionId and refreshes preserved session epoch", async () => {
      const { auth, authAdapter, sessionStore, user, futureExp } = createHarness();
      authAdapter.getActiveSessions.mockResolvedValueOnce({
        success: true,
        data: [
          { _id: "sess-current" as DatabaseId, user_id: user._id, expires: futureExp },
          { _id: "sess-other-1" as DatabaseId, user_id: user._id, expires: futureExp },
          { _id: "sess-other-2" as DatabaseId, user_id: user._id, expires: futureExp },
        ],
      });
      sessionStore.delete.mockRejectedValueOnce(new Error("redis blip"));

      const invalidated = await auth.invalidateAllUserSessions(
        user._id,
        { tenantId: "t1" as DatabaseId },
        "sess-current" as DatabaseId,
      );

      expect(invalidated).toEqual(["sess-other-1", "sess-other-2"]);
      expect(sessionStore.delete).toHaveBeenCalledWith("sess-other-1");
      expect(sessionStore.delete).toHaveBeenCalledWith("sess-other-2");
      expect(sessionStore.delete).not.toHaveBeenCalledWith("sess-current");
      expect(sessionStore.refreshSessionIssuedAt).toHaveBeenCalledWith(
        "sess-current",
        expect.any(Number),
      );
      expect(authAdapter.invalidateAllUserSessions).toHaveBeenCalledWith(user._id, {
        tenantId: "t1",
      });
      expect(isSessionRevoked(Date.now() - 1000, String(user._id), "t1")).toBe(true);
    });
  });

  describe("token management, rotation, validation, and consumption", () => {
    it("creates tokens with normalized email and handles string, wrapped, custom-error, and generic-error responses", async () => {
      const { auth, authAdapter, futureExp } = createHarness();

      // Wrapped success
      expect(
        await auth.createToken({
          user_id: "user-1" as DatabaseId,
          expires: futureExp,
          type: "reset",
        }),
      ).toBe("tok-created-123");

      // Raw string response
      authAdapter.createToken.mockResolvedValueOnce("raw-tok-abc");
      expect(
        await auth.createToken({
          user_id: "user-1" as DatabaseId,
          expires: futureExp,
          type: "access",
        }),
      ).toBe("raw-tok-abc");

      // Custom error message
      authAdapter.createToken.mockResolvedValueOnce({
        success: false,
        error: { message: "Quota exceeded" },
      });
      await expect(
        auth.createToken({ user_id: "user-1" as DatabaseId, expires: futureExp, type: "access" }),
      ).rejects.toThrow("Quota exceeded");

      // Generic failure
      authAdapter.createToken.mockResolvedValueOnce({ success: false });
      await expect(
        auth.createToken({ user_id: "user-1" as DatabaseId, expires: futureExp, type: "access" }),
      ).rejects.toThrow("Failed to create token");

      // User not found
      authAdapter.getUserById.mockResolvedValueOnce({ success: true, data: null });
      await expect(
        auth.createToken({ user_id: "ghost" as DatabaseId, expires: futureExp, type: "access" }),
      ).rejects.toThrow("User not found");
    });

    it("rotates tokens via adapter first, then falls back to create+delete, and throws 404 when missing", async () => {
      const { auth, authAdapter, futureExp } = createHarness();

      // 1. Adapter-level rotation succeeds
      expect(await auth.rotateToken("old-tok", futureExp)).toBe("tok-rotated-999");

      // 2. Adapter-level rotation returns failure -> fallback creates new token and deletes old
      authAdapter.rotateToken!.mockResolvedValueOnce({ success: false });
      expect(await auth.rotateToken("old-tok", futureExp)).toBe("tok-created-123");
      expect(authAdapter.deleteTokens).toHaveBeenCalledWith(["tok-id-1"]);

      // 3. Adapter has no rotateToken method & old token has no type -> defaults to "access"
      delete authAdapter.rotateToken;
      authAdapter.getTokenByValue.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "tok-id-2" as DatabaseId,
          token: "t2",
          user_id: "user-1" as DatabaseId,
          email: "a@b.c",
          type: "",
          expires: futureExp,
        },
      });
      await auth.rotateToken("t2", futureExp);
      expect(authAdapter.createToken).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "access" }),
      );

      // 4. Token not found in fallback -> 404
      authAdapter.getTokenByValue.mockResolvedValueOnce({ success: true, data: null });
      await expect(auth.rotateToken("missing-tok", futureExp)).rejects.toMatchObject({
        status: 404,
        body: { message: "Token not found" },
      });
    });

    it("covers getAllRoles, getAllTokens, updateToken, deleteTokens, blockTokens, unblockTokens, getTokenByValue", async () => {
      const { auth, authAdapter } = createHarness();

      expect(await auth.getAllRoles()).toHaveLength(1);
      expect(await auth.getAllTokens({ tenantId: "t1" as DatabaseId })).toEqual({
        success: true,
        data: [],
      });

      // Success paths
      expect((await auth.updateToken("t1" as DatabaseId, { blocked: true })).blocked).toBe(true);
      expect(await auth.deleteTokens(["t1", "t2"] as DatabaseId[])).toEqual({ deletedCount: 2 });
      expect(await auth.blockTokens(["t1"] as DatabaseId[])).toEqual({ modifiedCount: 1 });
      expect(await auth.unblockTokens(["t1"] as DatabaseId[])).toEqual({ modifiedCount: 1 });
      expect((await auth.getTokenByValue("tok-val"))?.token).toBe("tok-val");

      // Failure paths with custom message and default fallback message
      authAdapter.updateToken.mockResolvedValueOnce({ success: false, message: "Cannot update" });
      await expect(auth.updateToken("t1" as DatabaseId, {})).rejects.toMatchObject({
        status: 500,
        body: { message: "Cannot update" },
      });
      authAdapter.updateToken.mockResolvedValueOnce(undefined);
      await expect(auth.updateToken("t1" as DatabaseId, {})).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to update token" },
      });

      authAdapter.deleteTokens.mockResolvedValueOnce({ success: false, message: "Delete err" });
      await expect(auth.deleteTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Delete err" },
      });
      authAdapter.deleteTokens.mockResolvedValueOnce({ success: false });
      await expect(auth.deleteTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to delete tokens" },
      });

      authAdapter.blockTokens.mockResolvedValueOnce({ success: false, message: "Block err" });
      await expect(auth.blockTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Block err" },
      });
      authAdapter.blockTokens.mockResolvedValueOnce({ success: false });
      await expect(auth.blockTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to block tokens" },
      });

      authAdapter.unblockTokens.mockResolvedValueOnce({ success: false, message: "Unblock err" });
      await expect(auth.unblockTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Unblock err" },
      });
      authAdapter.unblockTokens.mockResolvedValueOnce({ success: false });
      await expect(auth.unblockTokens(["t1"] as DatabaseId[])).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to unblock tokens" },
      });

      authAdapter.getTokenByValue.mockResolvedValueOnce({ success: false, message: "Lookup err" });
      await expect(auth.getTokenByValue("x")).rejects.toMatchObject({
        status: 500,
        body: { message: "Lookup err" },
      });
      authAdapter.getTokenByValue.mockResolvedValueOnce({ success: false });
      await expect(auth.getTokenByValue("x")).rejects.toMatchObject({
        status: 500,
        body: { message: "Failed to get token" },
      });
    });

    it("handles all validateToken, validateRegistrationToken, consumeToken, and consumeRegistrationToken envelopes", async () => {
      const { auth, authAdapter } = createHarness();

      // validateToken: inner success with message
      expect(await auth.validateToken("tok-1")).toEqual({
        success: true,
        message: "Token valid",
        data: { success: true, message: "Token valid", details: { _id: "tok-id-1" } },
      });
      // validateToken: inner success without message -> default
      authAdapter.validateToken.mockResolvedValueOnce({ success: true, data: { success: true } });
      expect(await auth.validateToken("tok-1")).toEqual({
        success: true,
        message: "Token validated",
        data: { success: true },
      });
      // validateToken: outer success, inner failure
      authAdapter.validateToken.mockResolvedValueOnce({ success: true, data: { success: false } });
      expect(await auth.validateToken("tok-1")).toEqual({
        success: false,
        message: "Token validation failed",
      });
      // validateToken: outer failure with custom message
      authAdapter.validateToken.mockResolvedValueOnce({
        success: false,
        message: "Invalid signature",
      });
      expect(await auth.validateToken("tok-1")).toEqual({
        success: false,
        message: "Invalid signature",
      });

      // validateRegistrationToken: valid with details, valid without details, invalid
      const regOk = await auth.validateRegistrationToken("invite-1");
      expect(regOk.isValid).toBe(true);
      expect(regOk.details).toEqual({ _id: "tok-id-1" });
      expect(authAdapter.validateToken).toHaveBeenLastCalledWith(
        "invite-1",
        undefined,
        "invite-token",
        undefined,
      );

      authAdapter.validateToken.mockResolvedValueOnce({
        success: true,
        data: { success: true, message: "Valid invite", details: null },
      });
      expect(await auth.validateRegistrationToken("invite-2")).toEqual({
        isValid: true,
        message: "Valid invite",
        details: undefined,
      });

      authAdapter.validateToken.mockResolvedValueOnce({
        success: false,
        message: "Invite expired",
      });
      expect(await auth.validateRegistrationToken("invite-3")).toEqual({
        isValid: false,
        message: "Invite expired",
      });
      authAdapter.validateToken.mockResolvedValueOnce({ success: true, data: { success: false } });
      expect(await auth.validateRegistrationToken("invite-4")).toEqual({
        isValid: false,
        message: "Token validation failed",
      });

      // consumeToken: SQL boolean status true/false, non-boolean data object, Mongo error shape, empty fail
      expect(await auth.consumeRegistrationToken("invite-1")).toEqual({
        status: true,
        message: "Consumed",
        code: "OK",
      });
      expect(authAdapter.consumeToken).toHaveBeenLastCalledWith(
        "invite-1",
        undefined,
        "invite-token",
        undefined,
      );

      authAdapter.consumeToken.mockResolvedValueOnce({
        success: true,
        data: { status: false, code: "ALREADY_USED" },
      });
      expect(await auth.consumeToken("t1")).toEqual({
        status: false,
        message: "Failed to consume token",
        code: "ALREADY_USED",
      });
      // Facade callers that omit the type still get the explicit access type —
      // the adapter never receives an undefined type that would skip filtering.
      expect(authAdapter.consumeToken).toHaveBeenLastCalledWith(
        "t1",
        undefined,
        "access",
        undefined,
      );

      authAdapter.consumeToken.mockResolvedValueOnce({ success: true, data: { status: true } });
      expect(await auth.consumeToken("t1")).toEqual({
        status: true,
        message: "Consumed",
        code: undefined,
      });

      authAdapter.consumeToken.mockResolvedValueOnce({ success: true, data: { _id: "t1" } });
      expect(await auth.consumeToken("t1")).toEqual({ status: true, message: "Consumed" });

      authAdapter.consumeToken.mockResolvedValueOnce({
        success: false,
        message: "Token expired",
        error: { code: "TOKEN_EXPIRED" },
      });
      expect(await auth.consumeToken("t1")).toEqual({
        status: false,
        message: "Token expired",
        code: "TOKEN_EXPIRED",
      });

      authAdapter.consumeToken.mockResolvedValueOnce({ success: false });
      expect(await auth.consumeToken("t1")).toEqual({
        status: false,
        message: "Failed to consume token",
        code: undefined,
      });
    });
  });

  describe("authenticate edge paths, updateUserAttributes boundary, cookies, password policy, and API keys", () => {
    it("rejects no-password users, blocked users, HMR runner errors, DB errors, and survives audit sink errors", async () => {
      const { auth, authAdapter } = createHarness();
      const validHash = validPasswordHash;
      // Unknown / passwordless paths only need the dummy verify's `false` result.
      cryptoSpies.verifyDummyPassword.mockResolvedValue(false);

      // 1. User without password -> records no_password failure & returns null
      authAdapter.getUserByEmail.mockResolvedValueOnce({
        success: true,
        data: makeUser({ password: undefined }),
      });
      expect(await auth.authenticate("oauth@example.com", "AnyPass1!")).toBeNull();
      expect(boundarySpies.auditLog).toHaveBeenLastCalledWith(
        "Login failed: no_password",
        expect.objectContaining({ email: "oauth@example.com" }),
        { type: "user", id: null },
        "USER_LOGIN_FAILED",
        "medium",
        { reason: "no_password" },
        null,
        "failure",
      );

      // 2. Blocked user with valid password -> rejected, records account_blocked
      authAdapter.getUserByEmail.mockResolvedValueOnce({
        success: true,
        data: makeUser({ password: validHash, blocked: true }),
      });
      await expect(
        auth.authenticate("blocked@example.com", "ValidPass1!", "t1" as DatabaseId),
      ).rejects.toThrow(/Account is disabled/i);
      expect(boundarySpies.auditLog).toHaveBeenLastCalledWith(
        "Login failed: account_blocked",
        expect.objectContaining({ email: "blocked@example.com" }),
        { type: "user", id: null },
        "USER_LOGIN_FAILED",
        "medium",
        { reason: "account_blocked" },
        "t1",
        "failure",
      );

      // 3. Audit sink throwing must not crash authenticate
      boundarySpies.auditLog.mockRejectedValueOnce(new Error("audit ledger offline"));
      authAdapter.getUserByEmail.mockResolvedValueOnce({ success: true, data: null });
      expect(await auth.authenticate("unknown@example.com", "ValidPass1!")).toBeNull();

      // 4. Vite HMR runner closed error -> caught cleanly, returns null
      authAdapter.getUserByEmail.mockRejectedValueOnce(
        new Error("Vite module runner has been closed"),
      );
      expect(await auth.authenticate("hmr@example.com", "ValidPass1!")).toBeNull();

      // 5. Generic DB error -> caught cleanly, returns null
      authAdapter.getUserByEmail.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      expect(await auth.authenticate("down@example.com", "ValidPass1!")).toBeNull();
    });

    it("strips privilege escalation fields in updateUserAttributes unless allowPrivilegeEscalation=true", async () => {
      const { auth, authAdapter, user } = createHarness();

      // Without allowPrivilegeEscalation -> role/isAdmin/permissions stripped, password hashed, null email -> undefined
      await auth.updateUserAttributes(user._id, {
        username: "new-name",
        role: "admin",
        isAdmin: true,
        permissions: ["system:admin"],
        password: "StrongPass1!",
        email: null as unknown as string,
      });
      const sentSafe = authAdapter.updateUserAttributes.mock.calls[0][1];
      expect(sentSafe.username).toBe("new-name");
      expect(sentSafe.role).toBeUndefined();
      expect(sentSafe.isAdmin).toBeUndefined();
      expect(sentSafe.permissions).toBeUndefined();
      expect(sentSafe.email).toBeUndefined();
      expect(sentSafe.password).toMatch(/^\$argon2/);
      expect(boundarySpies.invalidateTurboAuthForUser).toHaveBeenCalledWith(String(user._id));
      expect(boundarySpies.invalidateLayoutUserCache).toHaveBeenCalledWith(
        String(user._id),
        undefined,
      );

      // With allowPrivilegeEscalation: true -> privilege fields preserved; survives cache invalidation throws
      boundarySpies.invalidateTurboAuthForUser.mockImplementationOnce(() => {
        throw new Error("turbo fail");
      });
      boundarySpies.invalidateLayoutUserCache.mockRejectedValueOnce(new Error("layout fail"));
      await auth.updateUserAttributes(
        user._id,
        { role: "admin", isAdmin: true },
        { allowPrivilegeEscalation: true, tenantId: "t-priv" as DatabaseId },
      );
      const sentAdmin = authAdapter.updateUserAttributes.mock.calls[1][1];
      expect(sentAdmin.role).toBe("admin");
      expect(sentAdmin.isAdmin).toBe(true);
      expect(boundarySpies.invalidateLayoutUserCache).toHaveBeenCalledWith(
        String(user._id),
        "t-priv",
      );

      // Adapter failure -> throws 500
      authAdapter.updateUserAttributes.mockResolvedValueOnce({ success: false });
      await expect(auth.updateUserAttributes(user._id, { username: "fail" })).rejects.toMatchObject(
        {
          status: 500,
          body: { message: "Failed to update user attributes" },
        },
      );
    });

    it("creates secure, insecure, and env-inferred session cookies correctly", () => {
      const { auth } = createHarness();

      expect(auth.createSessionCookie("s1" as DatabaseId, true)).toEqual({
        name: "__Host-auth_sessions",
        value: "s1",
        attributes: {
          httpOnly: true,
          secure: true,
          sameSite: "strict",
          maxAge: 86_400,
          path: "/",
        },
      });

      expect(auth.createSessionCookie("s2" as DatabaseId, false)).toEqual({
        name: "auth_sessions",
        value: "s2",
        attributes: {
          httpOnly: true,
          secure: false,
          sameSite: "lax",
          maxAge: 86_400,
          path: "/",
        },
      });

      // Default branch: production without TEST_MODE -> secure: true
      process.env.NODE_ENV = "production";
      delete process.env.TEST_MODE;
      expect(auth.createSessionCookie("s3" as DatabaseId)).toEqual({
        name: "auth_sessions",
        value: "s3",
        attributes: {
          httpOnly: true,
          secure: true,
          sameSite: "strict",
          maxAge: 86_400,
          path: "/",
        },
      });

      // A stray TEST_MODE in production must NOT disable Secure cookies.
      process.env.TEST_MODE = "true";
      delete process.env.TEST_API_SECRET;
      expect(auth.createSessionCookie("s4" as DatabaseId).attributes).toMatchObject({
        secure: true,
        sameSite: "strict",
      });

      // Only the explicit production harness opt-in allows an insecure cookie.
      const priorSecret = process.env.TEST_API_SECRET;
      process.env.TEST_API_SECRET = "unit-test-secret";
      try {
        expect(auth.createSessionCookie("s5" as DatabaseId).attributes).toMatchObject({
          secure: false,
          sameSite: "strict",
        });
      } finally {
        if (priorSecret === undefined) delete process.env.TEST_API_SECRET;
        else process.env.TEST_API_SECRET = priorSecret;
      }
    });

    it("returns status:false when updateUserPassword cannot find email and validates assertPasswordStrength", async () => {
      const { auth, authAdapter } = createHarness();

      authAdapter.getUserByEmail.mockResolvedValueOnce({ success: true, data: null });
      expect(await auth.updateUserPassword("nobody@example.com", "ValidPass1!")).toEqual({
        status: false,
        message: "User not found",
      });

      // Custom min length
      settingsState.passwordMinLength = 12;
      expect(() => auth.assertPasswordStrength("Short1!a")).toThrow();
      expect(() => auth.assertPasswordStrength("alllowercase1!")).toThrow();
      expect(() => auth.assertPasswordStrength("ALLUPPERCASE1!")).toThrow();
      expect(() => auth.assertPasswordStrength("NoDigitsHere!!")).toThrow();
      expect(() => auth.assertPasswordStrength("NoSpecialChar12")).toThrow();
      expect(() => auth.assertPasswordStrength("StrongPass123!")).not.toThrow();
    });

    it("delegates API key operations and invalidates credential auth cache on revokeApiKey", async () => {
      const { auth, authAdapter } = createHarness();
      const opts = { tenantId: "t-api" as DatabaseId };

      const created = await auth.createApiKey({ name: "CI Bot" }, opts);
      expect(created.success).toBe(true);
      expect(authAdapter.createApiKey).toHaveBeenCalledWith({ name: "CI Bot" }, opts);

      await auth.getApiKey("hmac-hash-1", opts);
      expect(authAdapter.getApiKey).toHaveBeenCalledWith("hmac-hash-1", opts);

      await auth.getApiKeyById("key-1" as DatabaseId, opts);
      expect(authAdapter.getApiKeyById).toHaveBeenCalledWith("key-1", opts);

      await auth.listApiKeys({ userId: "user-1" as DatabaseId }, { limit: 20, skip: 0 });
      expect(authAdapter.listApiKeys).toHaveBeenCalledWith(
        { userId: "user-1" },
        { limit: 20, skip: 0 },
      );

      await auth.updateApiKeyUsage("key-1" as DatabaseId, "10.0.0.1", opts);
      expect(authAdapter.updateApiKeyUsage).toHaveBeenCalledWith("key-1", "10.0.0.1", opts);

      // Revoke succeeds with existing hash -> clears cache tag + hash key
      const revokeRes = await auth.revokeApiKey("key-1" as DatabaseId, opts);
      expect(revokeRes.success).toBe(true);
      expect(boundarySpies.cacheClearByTags).toHaveBeenCalledWith(["api-key:key-1"], "t-api");
      expect(boundarySpies.cacheDelete).toHaveBeenCalledWith("apikey:hmac-hash-1", "t-api");

      // Revoke fails -> does NOT clear cache
      boundarySpies.cacheClearByTags.mockClear();
      boundarySpies.cacheDelete.mockClear();
      authAdapter.revokeApiKey.mockResolvedValueOnce({ success: false });
      const failedRevoke = await auth.revokeApiKey("key-1" as DatabaseId, opts);
      expect(failedRevoke.success).toBe(false);
      expect(boundarySpies.cacheClearByTags).not.toHaveBeenCalled();
    });

    it("exports working Argon2id hashPassword, verifyPassword, and verifyDummyPassword helpers", async () => {
      expect(DUMMY_ARGON2_HASH).toMatch(/^\$argon2id\$v=19\$/);
      const hashed = await hashPassword("QuantumSafe9!");
      expect(hashed).toMatch(/^\$argon2/);
      expect(await verifyPassword(hashed, "QuantumSafe9!")).toBe(true);
      expect(await verifyPassword(hashed, "WrongPass9!")).toBe(false);
      expect(await verifyDummyPassword("AnyPassword1!")).toBe(false);
      expect(await verifyDummyPassword("")).toBe(false);
    });
  });
});
