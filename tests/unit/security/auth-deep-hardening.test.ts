/**
 * @file tests/unit/security/auth-deep-hardening.test.ts
 * @description Focused security regression tests for Wave A auth, session, 2FA,
 * token, OAuth/SAML/OIDC, GDPR, and user endpoint hardening.
 *
 * Features:
 * - 2FA setup 409 guard, server-stored pending secret enforcement, backup code reauth & replay guard
 * - Cross-user and cross-tenant session revocation IDOR protection
 * - Website token mass-assignment allowlist, cache invalidation, and revoked-token fail-closed check
 * - SAML ?tenant= override guard and OIDC syncRolesOnLogin isAdmin/roleIds recomputation
 * - Invite token admin & master-only role privilege escalation guards
 * - GDPR export credential stripping and anonymize session revocation + blocking
 * - User GET /:userId PII restriction and self email-change session revocation
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import { createMockUser } from "../utils/mock-factories";

const mocks = vi.hoisted(() => ({
  invalidateWebsiteTokenAuth: vi.fn(async () => undefined),
  publishUserRevocation: vi.fn(async () => undefined),
  generateSAMLAuthUrl: vi.fn(async () => ({
    url: "https://idp.example.com/sso",
    requestId: "req-1",
  })),
  assertEmailDomainAllowed: vi.fn(),
  exchangeOidcCode: vi.fn(),
  getSsoProvider: vi.fn(),
  resolveJitRole: vi.fn(),
  setSsoSessionMetadata: vi.fn(async () => undefined),
  verifyPassword: vi.fn(async () => true),
  dbAuth: {
    getAllRoles: vi.fn(),
    createSession: vi.fn(),
    getActiveSessions: vi.fn(),
    updateUserAttributes: vi.fn(),
    getUserById: vi.fn(),
    getUserByEmail: vi.fn(),
    invalidateAllUserSessions: vi.fn(),
    deleteUserAndSessions: vi.fn(),
  },
  dbCrud: {
    deleteMany: vi.fn(async () => ({ success: true })),
  },
  auditLog: vi.fn(async () => undefined),
  auditQueryLogs: vi.fn(async () => ({ success: true, data: [] })),
}));

vi.mock("@src/databases/auth/turbo-auth-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/turbo-auth-cache")>();
  return {
    ...actual,
    invalidateWebsiteTokenAuth: mocks.invalidateWebsiteTokenAuth,
    getWebsiteTokenAuthCacheSync: vi.fn(() => null),
    setWebsiteTokenAuthCache: vi.fn(async () => undefined),
    isWebsiteTokenAuthNegativeHit: vi.fn(() => false),
    recordWebsiteTokenAuthMiss: vi.fn(),
  };
});

vi.mock("@src/databases/auth/revocation-publish.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/databases/auth/revocation-publish.server")>();
  return {
    ...actual,
    publishUserRevocation: mocks.publishUserRevocation,
  };
});

vi.mock("@src/databases/auth/saml-auth", () => ({
  generateSAMLAuthUrl: mocks.generateSAMLAuthUrl,
  assertEmailDomainAllowed: mocks.assertEmailDomainAllowed,
  handleSAMLResponse: vi.fn(),
  createSAMLConnection: vi.fn(),
  getSAMLConnectionConfig: vi.fn(),
  handleSAMLSLOEvent: vi.fn(),
  buildSAMLLogoutRequestUrl: vi.fn(),
}));

vi.mock("@src/databases/auth/sso-session", () => ({
  loadSsoProvidersFromSettings: vi.fn(async () => undefined),
  getSsoProvider: mocks.getSsoProvider,
  generatePkce: vi.fn(() => ({ codeVerifier: "v", codeChallenge: "c" })),
  buildOidcAuthorizationUrl: vi.fn(async () => ({
    success: true,
    url: "https://op.example.com/auth",
  })),
  exchangeOidcCode: mocks.exchangeOidcCode,
  resolveJitRole: mocks.resolveJitRole,
  setSsoSessionMetadata: mocks.setSsoSessionMetadata,
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    auth: mocks.dbAuth,
    crud: mocks.dbCrud,
  },
  getDb: () => ({ auth: mocks.dbAuth, crud: mocks.dbCrud }),
  getDbInitPromise: vi.fn(async () => undefined),
  auth: mocks.dbAuth,
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: {
    log: mocks.auditLog,
    queryLogs: mocks.auditQueryLogs,
  },
  auditService: {
    logEvent: vi.fn(async () => undefined),
  },
  AuditEventType: {
    DATA_EXPORT: "data_export",
    DATA_DELETION: "data_deletion",
    USER_LOGIN: "user_login",
    SECURITY_ALERT: "security_alert",
  },
}));

vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/core/settings-service")>();
  return {
    ...actual,
    getPrivateSettingSync: vi.fn((key: string) => {
      if (key === "JWT_SECRET_KEY") return "wave-a-test-jwt-secret-0123456789abcdef0123456789";
      if (key === "ENCRYPTION_KEY")
        return "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      return undefined;
    }),
  };
});

vi.mock("@src/databases/auth", () => ({
  verifyPassword: mocks.verifyPassword,
  hashPassword: vi.fn(async () => "hashed"),
}));

import { TwoFactorAuthService } from "@src/databases/auth/two-factor-auth";
import { encryptTotpSecret, getCurrentTOTPCode, hashBackupCode } from "@src/databases/auth/totp";
import { resetTotpReplayRegistry } from "@src/databases/auth/totp";
import { handle2FARoutes } from "@src/routes/api/[...path]/handlers/auth-2fa";
import { handleSessionsRoutes } from "@src/routes/api/[...path]/handlers/auth-session";
import {
  handleTokenRoutes,
  pickWebsiteTokenUpdateFields,
} from "@src/routes/api/[...path]/handlers/tokens";
import { WebsiteTokensNamespace } from "@src/services/sdk/namespaces/misc-namespaces";
import {
  handleOidcLoginCallback,
  handleOidcLoginStart,
  handleSAMLRoutes,
} from "@src/routes/api/[...path]/handlers/auth-oidc";
import { gdprService } from "@src/services/security/gdpr-service";
import { handleUserSpecificRoutes } from "@src/routes/api/[...path]/handlers/auth-users";
import { applyUserAttributeUpdate } from "@utils/server/user-attribute-update.server";
import type { DatabaseId } from "@src/content/types";

describe("Wave A — Auth, Sessions, 2FA, Tokens, OAuth/SAML & GDPR Deep Hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.JWT_SECRET_KEY = "wave-a-test-jwt-secret-0123456789abcdef0123456789";
    resetTotpReplayRegistry();
  });

  // ── 1. 2FA passwordless disable/takeover ────────────────────────────────
  describe("1. 2FA hardening", () => {
    it("initiate2FASetup rejects with 409 when 2FA is already enabled", async () => {
      const authDb = {
        getUserById: vi.fn(async () => ({
          success: true,
          data: { _id: "u1", is2FAEnabled: true, totpSecret: "enc" },
        })),
        updateUserAttributes: vi.fn(),
      };
      const svc = new TwoFactorAuthService(authDb as never);

      await expect(
        svc.initiate2FASetup("u1" as DatabaseId, "a@b.com", "t1" as DatabaseId),
      ).rejects.toMatchObject({
        status: 409,
        code: "TWO_FA_ALREADY_ENABLED",
      });
      expect(authDb.updateUserAttributes).not.toHaveBeenCalled();
    });

    it("complete2FASetup requires pending state and ignores attacker-supplied secret/backupCodes", async () => {
      const serverSecret = "JBSWY3DPEHPK3PXP";
      const attackerSecret = "MFRGGZDFMZTWQ2LK";
      const encryptedServerSecret = await encryptTotpSecret(serverSecret, "u1");
      const attackerCode = await getCurrentTOTPCode(attackerSecret);
      const serverCode = await getCurrentTOTPCode(serverSecret);

      // Rejects when not pending
      const nonPendingDb = {
        getUserById: vi.fn(async () => ({
          success: true,
          data: { _id: "u1", is2FAEnabled: false, twoFactorPending: false },
        })),
        updateUserAttributes: vi.fn(),
      };
      const nonPendingSvc = new TwoFactorAuthService(nonPendingDb as never);
      await expect(
        nonPendingSvc.complete2FASetup(
          "u1" as DatabaseId,
          attackerSecret,
          attackerCode,
          ["ATTACKER1"],
          "t1" as DatabaseId,
        ),
      ).rejects.toMatchObject({ status: 400, code: "TWO_FA_NOT_PENDING" });

      // Ignores attacker secret when pending
      const pendingDb = {
        getUserById: vi.fn(async () => ({
          success: true,
          data: {
            _id: "u1",
            is2FAEnabled: false,
            twoFactorPending: true,
            totpSecret: encryptedServerSecret,
            backupCodes: ["hashed-server-code-1"],
          },
        })),
        updateUserAttributes: vi.fn(async () => ({ success: true })),
      };
      const pendingSvc = new TwoFactorAuthService(pendingDb as never);

      // Attacker code for attackerSecret must fail
      const attackerOk = await pendingSvc.complete2FASetup(
        "u1" as DatabaseId,
        attackerSecret,
        attackerCode,
        ["ATTACKER-CODE"],
        "t1" as DatabaseId,
      );
      expect(attackerOk).toBe(false);
      expect(pendingDb.updateUserAttributes).not.toHaveBeenCalled();

      // Valid code for serverSecret succeeds and preserves server backup codes (not attacker's)
      const serverOk = await pendingSvc.complete2FASetup(
        "u1" as DatabaseId,
        attackerSecret,
        serverCode,
        ["ATTACKER-CODE"],
        "t1" as DatabaseId,
      );
      expect(serverOk).toBe(true);
      expect(pendingDb.updateUserAttributes).toHaveBeenCalledWith(
        "u1",
        expect.objectContaining({
          is2FAEnabled: true,
          twoFactorPending: false,
          backupCodes: ["hashed-server-code-1"],
        }),
        { tenantId: "t1" },
      );
    });

    it("POST /api/auth/2fa/regenerate-backup-codes requires password or valid x-reauth-token", async () => {
      const user = createMockUser({ _id: "u1", is2FAEnabled: true });
      const cms = {
        auth: {
          getUserById: vi.fn(async () => ({
            success: true,
            data: { _id: "u1", password: "stored-password-hash" },
          })),
        },
        db: {
          auth: {
            getUserById: vi.fn(async () => ({
              success: true,
              data: { _id: "u1", is2FAEnabled: true },
            })),
            updateUserAttributes: vi.fn(async () => ({ success: true })),
          },
        },
      };

      // Missing password and reauth token -> 401
      const noAuthEvent = createMockRequestEvent({
        method: "POST",
        path: "auth/2fa/regenerate-backup-codes",
        body: {},
        user,
        tenantId: "t1",
      });
      await expect(
        handle2FARoutes(noAuthEvent, cms as never, "t1" as DatabaseId, user, [
          "auth",
          "2fa",
          "regenerate-backup-codes",
        ]),
      ).rejects.toMatchObject({ status: 401, code: "REAUTH_REQUIRED" });

      // Wrong password -> 401
      mocks.verifyPassword.mockResolvedValueOnce(false);
      const badPwdEvent = createMockRequestEvent({
        method: "POST",
        path: "auth/2fa/regenerate-backup-codes",
        body: { password: "wrong" },
        user,
        tenantId: "t1",
      });
      await expect(
        handle2FARoutes(badPwdEvent, cms as never, "t1" as DatabaseId, user, [
          "auth",
          "2fa",
          "regenerate-backup-codes",
        ]),
      ).rejects.toMatchObject({ status: 401, code: "INVALID_PASSWORD" });

      // Valid password -> 200
      mocks.verifyPassword.mockResolvedValueOnce(true);
      const goodPwdEvent = createMockRequestEvent({
        method: "POST",
        path: "auth/2fa/regenerate-backup-codes",
        body: { password: "correct-password" },
        user,
        tenantId: "t1",
      });
      const res = await handle2FARoutes(goodPwdEvent, cms as never, "t1" as DatabaseId, user, [
        "auth",
        "2fa",
        "regenerate-backup-codes",
      ]);
      expect(res.status).toBe(200);
    });

    it("verify2FA blocks concurrent backup-code TOCTOU replay via TotpReplayRegistry", async () => {
      const code = "ABCD-1234";
      const hashed = await hashBackupCode(code);
      const authDb = {
        getUserById: vi.fn(async () => ({
          success: true,
          data: {
            _id: "u-replay",
            is2FAEnabled: true,
            backupCodes: [hashed],
          },
        })),
        updateUserAttributes: vi.fn(async () => ({ success: true })),
      };
      const svc = new TwoFactorAuthService(authDb as never);

      // Even if DB still returns the same backupCodes array (simulating concurrent race),
      // the second verification of the same code is rejected by the replay registry.
      const first = await svc.verify2FA("u-replay" as DatabaseId, code, "t1" as DatabaseId);
      const second = await svc.verify2FA("u-replay" as DatabaseId, code, "t1" as DatabaseId);

      expect(first.success).toBe(true);
      expect(first.method).toBe("backup");
      expect(second.success).toBe(false);
      expect(authDb.updateUserAttributes).toHaveBeenCalledTimes(1);
    });
  });

  // ── 2. Cross-user & cross-tenant session revocation IDOR ────────────────
  describe("2. Session revocation IDOR protection", () => {
    it("blocks non-admin revoking another user's session and blocks tenant admin revoking cross-tenant session", async () => {
      const victimSession = {
        _id: "sess-victim",
        user_id: "victim-user",
        tenantId: "tenant-b",
      };
      const cms = {
        auth: { logout: vi.fn(async () => undefined) },
        db: {
          auth: {
            getSessionTokenData: vi.fn(async (sid: string) =>
              sid === "sess-victim"
                ? { success: true, data: victimSession }
                : { success: true, data: null },
            ),
          },
        },
      };

      // Missing session -> 404
      const missingEvent = createMockRequestEvent({
        method: "DELETE",
        path: "user/sessions/sess-missing",
        user: createMockUser({ _id: "caller-1", role: "editor", tenantId: "tenant-a" }),
        tenantId: "tenant-a",
      });
      await expect(
        handleSessionsRoutes(
          missingEvent,
          cms as never,
          "tenant-a" as DatabaseId,
          missingEvent.locals.user,
          ["user", "sessions", "sess-missing"],
        ),
      ).rejects.toMatchObject({ status: 404 });

      // Non-admin revoking another user's session -> 403
      const idorEvent = createMockRequestEvent({
        method: "DELETE",
        path: "user/sessions/sess-victim",
        user: createMockUser({ _id: "caller-1", role: "editor", tenantId: "tenant-b" }),
        tenantId: "tenant-b",
      });
      await expect(
        handleSessionsRoutes(
          idorEvent,
          cms as never,
          "tenant-b" as DatabaseId,
          idorEvent.locals.user,
          ["user", "sessions", "sess-victim"],
        ),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // Tenant admin revoking cross-tenant session via ?admin=1 -> 403 FORBIDDEN_TENANT
      const tenantAdminEvent = createMockRequestEvent({
        method: "DELETE",
        path: "user/sessions/sess-victim",
        user: createMockUser({
          _id: "admin-a",
          role: "admin",
          isAdmin: true,
          tenantId: "tenant-a",
        }),
        tenantId: "tenant-a",
      });
      tenantAdminEvent.url.searchParams.set("admin", "1");
      await expect(
        handleSessionsRoutes(
          tenantAdminEvent,
          cms as never,
          "tenant-a" as DatabaseId,
          tenantAdminEvent.locals.user,
          ["user", "sessions", "sess-victim"],
        ),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_TENANT" });
      expect(cms.auth.logout).not.toHaveBeenCalled();

      // Global system admin revoking cross-tenant session -> 200
      const sysAdminEvent = createMockRequestEvent({
        method: "DELETE",
        path: "user/sessions/sess-victim",
        user: createMockUser({
          _id: "sys-admin",
          role: "admin",
          isAdmin: true,
          tenantId: null,
        }),
        tenantId: "tenant-a",
      });
      sysAdminEvent.url.searchParams.set("admin", "1");
      const okRes = await handleSessionsRoutes(
        sysAdminEvent,
        cms as never,
        "tenant-a" as DatabaseId,
        sysAdminEvent.locals.user,
        ["user", "sessions", "sess-victim"],
      );
      expect(okRes.status).toBe(200);
      expect(cms.auth.logout).toHaveBeenCalledWith("sess-victim");
    });
  });

  // ── 3. Website token mass assignment & cache invalidation ───────────────
  describe("3. Website token mass-assignment & cache invalidation", () => {
    it("allowlists only name, permissions, expiresAt on PUT /api/website-tokens/:id", async () => {
      const picked = pickWebsiteTokenUpdateFields({
        name: "Updated",
        permissions: ["content:read"],
        expiresAt: "2030-01-01T00:00:00.000Z",
        type: "admin-api",
        tenantId: "other-tenant",
        token: "forged",
        _id: "forged-id",
        createdBy: "admin",
        revoked: false,
      });
      expect(picked).toEqual({
        name: "Updated",
        permissions: ["content:read"],
        expiresAt: "2030-01-01T00:00:00.000Z",
      });

      const cms = {
        websiteTokens: {
          update: vi.fn(async () => ({ _id: "wt-1", name: "Updated" })),
        },
      };
      const adminUser = createMockUser({ _id: "a1", role: "admin", isAdmin: true });

      // Disallowed-only payload -> 400
      const badEvent = createMockRequestEvent({
        method: "PUT",
        path: "website-tokens/wt-1",
        body: { type: "admin-api", revoked: false, tenantId: "t2" },
        user: adminUser,
        tenantId: "t1",
      });
      await expect(
        handleTokenRoutes(badEvent, cms as never, "t1" as DatabaseId, ["website-tokens", "wt-1"]),
      ).rejects.toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
      expect(cms.websiteTokens.update).not.toHaveBeenCalled();
    });

    it("WebsiteTokensNamespace.update sanitizes payload and invalidates token auth cache", async () => {
      const crudUpdate = vi.fn(async () => ({
        success: true,
        data: { _id: "wt-1", name: "Safe" },
      }));
      const dbAdapterStub = {
        system: {
          websiteTokens: {
            getById: vi.fn(async () => ({
              success: true,
              data: { _id: "wt-1", token: "stored-hash-123" },
            })),
          },
        },
        crud: { update: crudUpdate },
      };

      const ns = new WebsiteTokensNamespace(dbAdapterStub as never);
      await ns.update(
        "wt-1",
        { name: "Safe", type: "admin-api", revoked: false, tenantId: "evil" },
        { tenantId: "t1" as DatabaseId },
      );

      expect(crudUpdate).toHaveBeenCalledWith(
        "websiteTokens",
        "wt-1",
        { name: "Safe" },
        { tenantId: "t1" },
      );
      expect(mocks.invalidateWebsiteTokenAuth).toHaveBeenCalledWith(
        "wt-1",
        "t1",
        "stored-hash-123",
      );
    });
  });

  // ── 6. SAML ?tenant= override & OIDC syncRolesOnLogin ───────────────────
  describe("6. SAML tenant binding & OIDC syncRolesOnLogin", () => {
    it("SAML login ignores untrusted ?tenant= query param when request tenantId is present", async () => {
      const event = createMockRequestEvent({
        method: "GET",
        path: "auth/saml/login?tenant=attacker-tenant&product=sveltycms",
        tenantId: "tenant-real",
      });

      const res = await handleSAMLRoutes(event, {} as never, "tenant-real" as DatabaseId, [
        "auth",
        "saml",
        "login",
      ]);
      expect(res.status).toBe(200);
      expect(mocks.generateSAMLAuthUrl).toHaveBeenCalledWith(
        "tenant-real",
        "sveltycms",
        expect.any(String),
      );
    });

    it("OIDC syncRolesOnLogin recomputes isAdmin and roleIds alongside role", async () => {
      const jar = new Map<string, string>();
      const cookies = {
        get: vi.fn((k: string) => jar.get(k)),
        set: vi.fn((k: string, v: string) => jar.set(k, v)),
        delete: vi.fn((k: string) => jar.delete(k)),
      };

      mocks.getSsoProvider.mockReturnValue({
        id: "okta",
        type: "oidc",
        jitProvisioning: false,
        syncRolesOnLogin: true,
      });
      mocks.resolveJitRole.mockReturnValue("editor");
      mocks.dbAuth.getAllRoles.mockResolvedValue([
        { _id: "admin", name: "admin", isAdmin: true },
        { _id: "editor", name: "editor", isAdmin: false },
      ]);
      mocks.dbAuth.updateUserAttributes.mockResolvedValue({ success: true });
      mocks.dbAuth.getActiveSessions.mockResolvedValue({ success: true, data: [] });
      mocks.dbAuth.createSession.mockResolvedValue({ success: true, data: { _id: "s-oidc" } });

      // Start flow to mint valid signed state cookie
      await handleOidcLoginStart({
        url: new URL("https://cms.example.com/api/auth/oidc-login?provider=okta"),
        cookies,
        locals: {},
      } as never);
      const cookieVal = jar.get("oidc_login_state")!;
      const parsed = JSON.parse(
        Buffer.from(cookieVal.split(".")[0], "base64url").toString("utf8"),
      ) as { state: string; nonce: string };

      mocks.exchangeOidcCode.mockResolvedValue({
        success: true,
        payload: { email: "demoted@example.com", email_verified: true, nonce: parsed.nonce },
      });

      const cms = {
        auth: {
          getUserByEmail: vi.fn(async () => ({
            success: true,
            data: {
              _id: "u-demote",
              email: "demoted@example.com",
              role: "admin",
              roleIds: ["admin"],
              isAdmin: true,
              blocked: false,
            },
          })),
        },
      };

      await handleOidcLoginCallback(
        {
          url: new URL(
            `https://cms.example.com/api/auth/oidc-callback?code=c1&state=${parsed.state}`,
          ),
          request: { headers: new Headers() },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        cms as never,
        "t1" as DatabaseId,
        cookies,
      );

      expect(mocks.dbAuth.updateUserAttributes).toHaveBeenCalledWith(
        "u-demote",
        { role: "editor", roleIds: ["editor"], isAdmin: false },
        expect.objectContaining({ tenantId: "t1", allowPrivilegeEscalation: true }),
      );
    });
  });

  // ── 7. Invite token privilege escalation ────────────────────────────────
  describe("7. Invite token privilege escalation guard", () => {
    it("blocks non-admin from inviting admin roles and non-system-admin from inviting master-only roles", async () => {
      const cms = {
        auth: {
          tokens: {
            create: vi.fn(async () => ({ success: true, data: "tok-1" })),
          },
        },
      };

      // Non-admin with api:token permission trying to invite admin -> 403
      const editorUser = createMockUser({ _id: "e1", role: "editor", isAdmin: false });
      const editorEvent = createMockRequestEvent({
        method: "POST",
        path: "token/create-token",
        body: { email: "new@example.com", role: "admin" },
        user: editorUser,
        tenantId: "t1",
      });
      editorEvent.locals.roles = [
        { _id: "editor", name: "editor", isAdmin: false, permissions: ["api:token"] },
        { _id: "admin", name: "admin", isAdmin: true, permissions: [] },
      ] as never;

      await expect(
        handleTokenRoutes(editorEvent, cms as never, "t1" as DatabaseId, ["token", "create-token"]),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_ADMIN_ROLE" });

      // Tenant admin trying to invite master-only role ("super-admin") -> 403 FORBIDDEN_SYSTEM_ROLE
      const tenantAdmin = createMockUser({
        _id: "ta1",
        role: "admin",
        isAdmin: true,
        tenantId: "t1",
      });
      const tenantAdminEvent = createMockRequestEvent({
        method: "POST",
        path: "token/create-token",
        body: { email: "sys@example.com", role: "super-admin" },
        user: tenantAdmin,
        tenantId: "t1",
      });
      tenantAdminEvent.locals.roles = [
        { _id: "admin", name: "admin", isAdmin: true, permissions: [] },
      ] as never;

      await expect(
        handleTokenRoutes(tenantAdminEvent, cms as never, "t1" as DatabaseId, [
          "token",
          "create-token",
        ]),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_SYSTEM_ROLE" });
      expect(cms.auth.tokens.create).not.toHaveBeenCalled();
    });
  });

  // ── 8. GDPR export credential leak & anonymize session revocation ───────
  describe("8. GDPR export sanitization & anonymize session revocation", () => {
    it("exportUserData strips credentials from profile", async () => {
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "u-gdpr",
          email: "gdpr@example.com",
          username: "gdpr-user",
          password: "$argon2id$secret-hash",
          totpSecret: "encrypted-totp",
          backupCodes: ["hash1", "hash2"],
          resetToken: "reset-secret",
          googleRefreshToken: "oauth-refresh",
        },
      });

      const exported = await gdprService.exportUserData("u-gdpr", "t1");
      const profile = exported.profile as Record<string, unknown>;
      expect(profile.email).toBe("gdpr@example.com");
      expect(profile.password).toBeUndefined();
      expect(profile.totpSecret).toBeUndefined();
      expect(profile.backupCodes).toBeUndefined();
      expect(profile.resetToken).toBeUndefined();
      expect(profile.googleRefreshToken).toBeUndefined();
    });

    it("anonymizeUser blocks account, invalidates all sessions, and publishes user revocation", async () => {
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: { _id: "u-anon-1234", email: "anon@example.com" },
      });
      mocks.dbAuth.getActiveSessions.mockResolvedValueOnce({
        success: true,
        data: [{ _id: "sess-a1" }, { _id: "sess-a2" }],
      });
      mocks.dbAuth.updateUserAttributes.mockResolvedValueOnce({ success: true });
      mocks.dbAuth.invalidateAllUserSessions.mockResolvedValueOnce({ success: true });

      const ok = await gdprService.anonymizeUser("u-anon-1234", "t1");
      expect(ok).toBe(true);
      expect(mocks.dbAuth.updateUserAttributes).toHaveBeenCalledWith(
        "u-anon-1234",
        expect.objectContaining({ blocked: true }),
        { tenantId: "t1" },
      );
      expect(mocks.dbAuth.invalidateAllUserSessions).toHaveBeenCalledWith("u-anon-1234", {
        tenantId: "t1",
      });
      expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u-anon-1234", "t1");
    });
  });

  // ── 9. User PII leak & self email change session revocation ─────────────
  describe("9. User GET /:userId PII restriction & email change session revocation", () => {
    it("GET /api/user/:userId restricts fields for non-self callers without user:manage", async () => {
      const targetUser = {
        _id: "u-target",
        username: "target",
        email: "target@private.example",
        role: "admin",
        permissions: ["system:admin"],
        avatar: "/a.png",
        firstName: "Tar",
        lastName: "Get",
        password: "secret",
      };
      const cms = {
        auth: {
          getUserById: vi.fn(async () => ({ success: true, data: targetUser })),
        },
      };

      // Non-self without user:manage -> restricted row
      const viewer = createMockUser({ _id: "u-viewer", role: "editor", isAdmin: false });
      const viewerEvent = createMockRequestEvent({
        method: "GET",
        path: "user/u-target",
        user: viewer,
        tenantId: "t1",
      });
      viewerEvent.locals.roles = [{ _id: "editor", permissions: ["api:user"] }] as never;

      const viewerRes = await handleUserSpecificRoutes(
        viewerEvent,
        cms as never,
        "t1" as DatabaseId,
        viewer,
        "u-target",
        ["user", "u-target"],
      );
      const viewerBody = await viewerRes.json();
      expect(viewerBody.data).toEqual({
        _id: "u-target",
        username: "target",
        avatar: "/a.png",
        firstName: "Tar",
        lastName: "Get",
      });
      expect(viewerBody.data.email).toBeUndefined();
      expect(viewerBody.data.role).toBeUndefined();

      // Self -> full sanitized user (includes email, excludes password)
      const selfUser = createMockUser({ _id: "u-target", role: "editor", isAdmin: false });
      const selfEvent = createMockRequestEvent({
        method: "GET",
        path: "user/u-target",
        user: selfUser,
        tenantId: "t1",
      });
      const selfRes = await handleUserSpecificRoutes(
        selfEvent,
        cms as never,
        "t1" as DatabaseId,
        selfUser,
        "u-target",
        ["user", "u-target"],
      );
      const selfBody = await selfRes.json();
      expect(selfBody.data.email).toBe("target@private.example");
      expect(selfBody.data.password).toBeUndefined();
    });

    it("applyUserAttributeUpdate revokes other active sessions but keeps the current one when email is updated", async () => {
      const caller = createMockUser({
        _id: "u-self",
        email: "old@example.com",
        role: "editor",
        isAdmin: false,
      });
      const event = createMockRequestEvent({
        method: "PATCH",
        path: "user/u-self",
        user: caller,
        tenantId: "t1",
      });
      event.locals.session_id = "sess-current" as DatabaseId;

      const logout = vi.fn(async () => ({ success: true }));
      const invalidateAllUserSessions = vi.fn(async () => ({ success: true }));
      const cms = {
        auth: {
          getUserById: vi.fn(async () => ({
            success: true,
            data: { _id: "u-self", email: "old@example.com", password: "stored-password-hash" },
          })),
          updateUserAttributes: vi.fn(async () => ({
            success: true,
            data: { _id: "u-self", email: "new@example.com" },
          })),
          getActiveSessions: vi.fn(async () => ({
            success: true,
            data: [{ _id: "sess-current" }, { _id: "sess-other" }],
          })),
          logout,
          invalidateAllUserSessions,
        },
      };

      mocks.verifyPassword.mockResolvedValueOnce(true);

      await applyUserAttributeUpdate(event, cms as never, "t1" as DatabaseId, {
        user_id: "u-self",
        email: "new@example.com",
        currentPassword: "valid-password",
      });

      // Every OTHER device is revoked...
      expect(logout).toHaveBeenCalledTimes(1);
      expect(logout).toHaveBeenCalledWith("sess-other");
      // ...and the caller's own session survives the profile edit.
      expect(logout).not.toHaveBeenCalledWith("sess-current");
      expect(invalidateAllUserSessions).not.toHaveBeenCalled();
    });

    it("applyUserAttributeUpdate revokes ALL target sessions when an admin resets another user's email", async () => {
      const admin = createMockUser({
        _id: "admin-1",
        email: "admin@example.com",
        role: "admin",
        isAdmin: true,
      });
      const event = createMockRequestEvent({
        method: "POST",
        path: "user/update-user-attributes",
        user: admin,
        tenantId: "t1",
      });
      event.locals.session_id = "sess-admin" as DatabaseId;

      const logout = vi.fn(async () => ({ success: true }));
      const invalidateAllUserSessions = vi.fn(async () => ({ success: true }));
      const cms = {
        auth: {
          updateUserAttributes: vi.fn(async () => ({
            success: true,
            data: { _id: "u-target", email: "reset@example.com" },
          })),
          logout,
          invalidateAllUserSessions,
        },
      };

      await applyUserAttributeUpdate(event, cms as never, "t1" as DatabaseId, {
        user_id: "u-target",
        newUserData: { email: "reset@example.com" },
      });

      expect(invalidateAllUserSessions).toHaveBeenCalledWith("u-target", { tenantId: "t1" });
      expect(logout).not.toHaveBeenCalled();
    });
  });
});
