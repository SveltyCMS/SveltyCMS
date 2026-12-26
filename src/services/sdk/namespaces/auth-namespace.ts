/**
 * @file src/services/sdk/namespaces/auth-namespace.ts
 * @description Authentication namespace for LocalCMS SDK.
 */
import { hasTenantBypass, withSystemScope } from "@src/databases/system-tenant-scope";
import { parseJsonArrayField } from "@src/databases/core/relational-utils";
import { lazyModule } from "@utils/lazy-module";

import {
  invalidateSessionCache,
  invalidateUserSessionCaches,
} from "@src/databases/auth/session-cache";

/** Cached lazy handle to the turbo GET hook — one module-registry lookup instead of one per call. */
const loadHandleTurboGetModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/turbo-auth-cache"),
);

/** Cached lazy handle to the SSO session store — one module-registry lookup instead of one per call. */
const loadSsoSessionModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/sso-session"),
);

import { AppError, getErrorMessage, raise, rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { dateToISODateString, isoDateStringToDate } from "@src/utils/date";
import { verifyPassword, verifyDummyPassword } from "@utils/security/crypto";
import { isMultiTenantEnabled, withTenant } from "@utils/tenant-isolation.server";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import {
  invalidatePermissionCache,
  isAcceptablePermissionId,
  isMfaRequiredForUser,
} from "@src/databases/auth/permissions";
import { sessionTtlMs, isAdmin } from "@src/databases/auth/constants";
import {
  evaluateSystemAdmin,
  isReservedRoleIdentifier,
  recordSystemAdminAudit,
} from "@src/databases/auth/system-admin";
import { invalidateRolesCache } from "@src/databases/auth/authorization-cache";
import { isAutomatedTestHarness } from "@utils/private-config-policy";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import type {
  BaseQueryOptions,
  DatabaseId,
  IAuthAdapter,
  IDBAdapter,
  ISODateString,
  DatabaseResult,
} from "@src/databases/db-interface";

/** Local SDK error wrapper — inlined to avoid Rolldown dropping the safe-call chunk in production builds. */
async function safeCall<T>(fn: () => Promise<T>, context?: string): Promise<DatabaseResult<T>> {
  try {
    const data = await fn();
    return { success: true, data };
  } catch (err: unknown) {
    rethrow(err);
    if (err instanceof AppError) {
      return {
        success: false,
        message: err.message,
        error: {
          code: err.code || "APP_ERROR",
          message: err.message,
          statusCode: err.status,
        },
      };
    }
    const message = context ? `${context}: ${getErrorMessage(err)}` : getErrorMessage(err);
    return {
      success: false,
      message,
      // Read the message directly instead of allocating an intermediate Error
      // whose only purpose was its `.message` property.
      error: { code: "SDK_ERROR", message: err instanceof Error ? err.message : String(err) },
    };
  }
}
import type { Role, User } from "@src/databases/auth/types";

import { type LocalApiOptions } from "./types";

/** Compiled once — the email shape check is identical on every call path. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type LoginFailureReason =
  | "invalid_password"
  | "unknown_user"
  | "account_locked"
  | "account_blocked"
  | "no_password";

/**
 * Record one failed login attempt. The password is never accepted, so the row
 * cannot carry credential material.
 */
async function recordLoginFailure(params: {
  email: string;
  reason: LoginFailureReason;
  tenantId?: DatabaseId | null;
  ip?: string;
}): Promise<void> {
  try {
    await auditLogService.log(
      `Login failed: ${params.reason}`,
      { id: null, email: params.email, ip: params.ip },
      { type: "user", id: null },
      AuditEventType.USER_LOGIN_FAILED,
      "medium",
      { reason: params.reason },
      params.tenantId ?? null,
      "failure",
    );
  } catch (err) {
    logger.error("[Auth] Failed to write USER_LOGIN_FAILED audit event", {
      reason: params.reason,
      error: getErrorMessage(err),
    });
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface UserOptions extends LocalApiOptions {
  page?: number;
  limit?: number;
  search?: string;
  sort?: string;
  order?: "asc" | "desc";
  /** Extra equality filters merged over tenantId (e.g. role/blocked from the admin user table). */
  filter?: Record<string, unknown>;
}

interface UserUpdateOptions extends LocalApiOptions {
  userId: string;
}

interface TokenOptions extends LocalApiOptions {
  search?: string;
  page?: number;
  limit?: number;
  sort?: string;
  order?: "asc" | "desc";
}

interface TokenCreateInput extends LocalApiOptions {
  email: string;
  expires: string;
  role: string;
  userId: string;
}

import { AuthGuardService } from "@src/services/security/auth-guard";

// ─── AuthNamespace ───────────────────────────────────────────────────────────

/**
 * Authentication Namespace
 */
export class AuthNamespace {
  public tokens: TokensNamespace;

  constructor(private _dbAdapter: IDBAdapter) {
    this.tokens = new TokensNamespace(this._dbAdapter);
  }

  private getAuth(): IAuthAdapter {
    // Resolved per call on purpose: `_dbAdapter` is a self-healing proxy, so a
    // cached handle would pin a stale auth adapter after a DB re-initialization.
    return this._dbAdapter.auth;
  }

  async validateToken(
    token: string,
    options: {
      type?: "session" | "invite-token" | "reset" | "api";
      category?: string;
      tenantId?: DatabaseId | null;
    } = {},
  ) {
    return safeCall(async () => {
      const { type = "api", tenantId } = options;
      return AuthGuardService.validateToken(token, type, {
        tenantId: (tenantId || undefined) as DatabaseId,
      });
    });
  }

  async listUsers(options: UserOptions = {}) {
    return safeCall(async () => {
      const { tenantId, page = 1, limit = 10, search, sort, order } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");

      const filter: Record<string, any> = {};
      if (options.filter && typeof options.filter === "object") {
        Object.assign(filter, options.filter);
      }
      if (tenantId) filter.tenantId = tenantId as DatabaseId;
      if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter.$or = [
          { email: { $regex: escapedSearch, $options: "i" } },
          { username: { $regex: escapedSearch, $options: "i" } },
        ];
      }

      const sortOption: Record<string, "asc" | "desc"> = {};
      if (sort) {
        sortOption[sort] = order === "asc" ? "asc" : "desc";
      } else {
        sortOption.createdAt = "desc";
      }

      // 🚀 Prefer crud.findPage (limit+1 hasMore + optional total via cached count)
      // when no complex $or search — falls back to auth.getAllUsers otherwise.
      const useFindPage =
        !search &&
        typeof this._dbAdapter?.crud?.findPage === "function" &&
        typeof this._dbAdapter?.crud?.count === "function";

      if (useFindPage) {
        const pageRes = await this._dbAdapter.crud.findPage("auth_users", filter, {
          tenantId: tenantId as DatabaseId,
          limit,
          offset: (page - 1) * limit,
          sort: sortOption,
          total: "exact",
          skipMeta: true,
        });
        if (!pageRes.success) throw new AppError(pageRes.message || "listUsers failed", 500);
        const totalItems = pageRes.data.total ?? pageRes.data.items.length;
        return {
          data: pageRes.data.items,
          pagination: {
            totalItems,
            page,
            limit,
            totalPages: Math.ceil(totalItems / limit) || 1,
            hasMore: pageRes.data.hasMore,
          },
        };
      }

      const [usersResult, totalResult] = await Promise.all([
        auth.getAllUsers(
          {
            filter,
            limit,
            offset: (page - 1) * limit,
            sort: sortOption,
          },
          { tenantId: tenantId as DatabaseId },
        ),
        auth.getUserCount(filter, { tenantId: tenantId as DatabaseId }),
      ]);

      if (!usersResult.success) throw new AppError(usersResult.message, 500);
      if (!totalResult.success) throw new AppError(totalResult.message, 500);

      return {
        data: usersResult.data,
        pagination: {
          totalItems: totalResult.data,
          page,
          limit,
          totalPages: Math.ceil((totalResult.data as number) / limit),
        },
      };
    });
  }

  async createUser(userData: any, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const { email, password, confirmPassword } = userData;
      if (!email || !EMAIL_PATTERN.test(email)) {
        throw new AppError("Invalid email format", 400);
      }
      if (password && confirmPassword && password !== confirmPassword) {
        throw new AppError("Passwords do not match", 400);
      }
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      const resolvedTenantId = tenantId !== undefined ? tenantId : userData.tenantId;
      const result = await auth.createUser({ ...userData, tenantId: resolvedTenantId });
      // Unwrap the adapter DatabaseResult: safeCall must surface adapter failures
      // (e.g. duplicate email) as { success: false }, not nest them under data.
      if (!result || (typeof result === "object" && "success" in result && !result.success)) {
        throw new AppError(
          (result as { message?: string })?.message || "Failed to create user",
          400,
        );
      }
      return (result as { data?: unknown }).data;
    });
  }

  /**
   * Drop the cached layout-user snapshot for one user.
   *
   * `getFreshLayoutUser()` (src/utils/server/layout-caches.server.ts) feeds the (app)
   * layout — including the sidebar/profile avatar — from a 15 s L1 entry, and only the
   * `PUT /api/user/update-user-attributes` route invalidates it. Any profile write that
   * goes through this namespace instead must clear it too, or the UI keeps serving the
   * old snapshot for up to 15 s (E2E `profile.spec.ts:174` "Delete Avatar" reproduced
   * exactly that on 2026-09-27: the avatar persisted, the modal's refreshed page data
   * still said `avatar: null`, so the delete button never rendered).
   *
   * Best-effort: the entry expires on its own, and the helper is server-only.
   */
  private async invalidateLayoutUserSnapshot(userId: string, tenantId?: DatabaseId | null) {
    try {
      const { invalidateLayoutUserCache } = await import("@utils/server/layout-caches.server");
      await invalidateLayoutUserCache(String(userId), tenantId ?? undefined);
    } catch {
      // Non-critical — caches expire naturally after TTL
    }
  }

  async saveAvatar(avatar: string, options: UserUpdateOptions) {
    return safeCall(async () => {
      const { userId, tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      const result = await auth.updateUserAttributes(
        userId as DatabaseId,
        { avatar },
        { tenantId: tenantId as DatabaseId },
      );
      if (!result.success) throw new AppError(result.message || "Failed to save avatar", 400);
      await this.invalidateLayoutUserSnapshot(userId, tenantId as DatabaseId);
      return result.data;
    });
  }

  async getUserByEmail(email: string, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      // System scope or explicit global scope (`null`): forward explicit tenant decision
      const criteria: { email: string; tenantId?: DatabaseId | null } = { email };
      if (!hasTenantBypass(options) && tenantId !== undefined && tenantId !== "") {
        criteria.tenantId = tenantId as DatabaseId | null;
      }
      const result = await auth.getUserByEmail(criteria, {
        tenantId: criteria.tenantId,
        systemScope: options.systemScope,
      });
      if (!result.success || !result.data) throw new AppError("User not found", 404);
      return result.data;
    });
  }

  async deleteUser(userId: string, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      await this.assertNotLastAdmin(auth, [userId], tenantId);
      return auth.deleteUser(userId as DatabaseId, { tenantId: tenantId as DatabaseId });
    });
  }

  /**
   * Refuse to delete or block the final active administrator of a scope.
   *
   * Admin detection uses the dialect-tolerant `isAdmin()` helper (role name or
   * `isAdmin` flag). The affected scope is the TARGET users' tenant (or the
   * global scope for null-tenant users), so a global caller cannot silently
   * empty a tenant's admin roster either. A "remaining" admin must be
   * unblocked, in the same tenant, and not part of the mutation set. Without
   * this guard a tenant can be left without any account able to manage users.
   * Capability-checked so partial adapter stubs (unit tests, legacy adapters)
   * are not broken by an unrelated mutation.
   */
  private async assertNotLastAdmin(
    auth: IAuthAdapter,
    targetIds: readonly string[],
    tenantId: DatabaseId | null | undefined,
  ): Promise<void> {
    if (targetIds.length === 0) return;
    if (typeof auth.getUserById !== "function" || typeof auth.getAllUsers !== "function") return;

    const lookupOptions: BaseQueryOptions = tenantId
      ? { tenantId }
      : withSystemScope("auth-bootstrap");
    const targets = new Set(targetIds.map(String));
    /** Affected scopes, keyed by tenant id ("" = global/null-tenant). */
    const affectedTenants = new Map<string, DatabaseId | null>();

    for (const id of targetIds) {
      const res = await auth.getUserById(id as DatabaseId, lookupOptions);
      const candidate = res?.success ? res.data : null;
      if (!candidate || !isAdmin(candidate) || candidate.blocked) continue;
      const ownerTenant = (candidate.tenantId ?? null) as DatabaseId | null;
      affectedTenants.set(ownerTenant ? String(ownerTenant) : "", ownerTenant);
    }
    if (affectedTenants.size === 0) return;

    for (const ownerTenant of affectedTenants.values()) {
      const usersRes = await auth.getAllUsers(
        undefined,
        ownerTenant ? { tenantId: ownerTenant } : withSystemScope("auth-bootstrap"),
      );
      if (!usersRes?.success) {
        logger.error("[Auth] Last-admin guard could not read users; refusing mutation", {
          tenantId: ownerTenant ?? null,
        });
        raise(500, "Unable to verify remaining administrators", "LAST_ADMIN_CHECK_FAILED");
      }

      const hasRemainingAdmin = (usersRes.data ?? []).some((candidate) => {
        if (!isAdmin(candidate) || candidate.blocked) return false;
        const candidateTenant = (candidate.tenantId ?? null) as DatabaseId | null;
        if (String(candidateTenant ?? "") !== String(ownerTenant ?? "")) return false;
        return !targets.has(String(candidate._id));
      });
      if (!hasRemainingAdmin) {
        raise(409, "Cannot delete or block the last administrator in this scope", "LAST_ADMIN");
      }
    }
  }

  async getAllRoles(options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      return auth.getAllRoles({ tenantId: (tenantId ?? null) as DatabaseId | null });
    });
  }

  async getUserCount(filter: any = {}, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      const result = await auth.getUserCount(filter, {
        tenantId: tenantId as DatabaseId,
      });
      if (!result.success) throw new AppError(result.message || "Failed to get user count", 500);
      return result.data;
    });
  }

  async deleteAvatar(options: UserUpdateOptions) {
    return safeCall(async () => {
      const { userId, tenantId } = options;
      const auth = await this.getAuth();
      const result = await auth.updateUserAttributes(
        userId as DatabaseId,
        { avatar: undefined },
        { tenantId: tenantId as DatabaseId },
      );
      if (!result.success) throw new AppError(result.message || "Failed to delete avatar", 400);
      await this.invalidateLayoutUserSnapshot(userId, tenantId as DatabaseId);
      return result.data;
    });
  }

  async getUserById(userId: string, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");
      const result = await auth.getUserById(userId as DatabaseId, {
        tenantId: tenantId as DatabaseId,
      });
      if (!result.success || !result.data) {
        throw new AppError("User not found", 404, "USER_NOT_FOUND");
      }
      return result.data;
    });
  }

  async updateUserAttributes(userId: string, data: any, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId, systemScope, allowPrivilegeEscalation } = options;
      const auth = await this.getAuth();
      // Forward branded systemScope (E2E / null-tenant) and
      // allowPrivilegeEscalation (admin / seed role assignment)
      // Single options bag — the conditional spreads built up to three
      // throwaway objects per call; assign conditionally instead (same keys).
      const updateOptions: BaseQueryOptions & { allowPrivilegeEscalation?: boolean } = {};
      if (tenantId !== undefined && tenantId !== "") {
        updateOptions.tenantId = tenantId as DatabaseId | null;
      }
      if (systemScope) updateOptions.systemScope = systemScope;
      if (allowPrivilegeEscalation) updateOptions.allowPrivilegeEscalation = true;
      const result = await auth.updateUserAttributes(userId as DatabaseId, data, updateOptions);
      if (!result || (typeof result === "object" && "success" in result && !result.success)) {
        throw new AppError(
          (result as { message?: string })?.message || "Failed to update user",
          400,
        );
      }
      // 🛡️ Turbo-auth + session caches snapshot per-session user data — clear
      // the user's entries so profile edits (username/email/avatar) show
      // immediately after reload instead of after the session/TTL windows.
      try {
        invalidateUserSessionCaches(String(userId));
      } catch {
        // Non-critical — caches expire naturally after TTL
      }
      // 🛡️ A role/permission change is an authorization change, not a profile
      // edit: the per-user permission cache and the stored session snapshot
      // both carry the old role. `blocked` belongs in the same class — a warm
      // session snapshot is consulted before the DB, so a block must revoke it.
      if (
        data &&
        typeof data === "object" &&
        ["role", "roles", "roleIds", "isAdmin", "permissions", "blocked"].some((field) =>
          Object.hasOwn(data, field),
        )
      ) {
        try {
          invalidatePermissionCache(String(userId));
        } catch (error) {
          logger.debug("[auth-namespace] suppressed error", error);
        }
        try {
          // Revoke first: the epoch + distributed marker invalidate any session
          // that is not enumerated below (other workers, re-primed LRUs).
          const { publishUserRevocation } =
            await import("@src/databases/auth/revocation-publish.server");
          await publishUserRevocation(String(userId), tenantId as string | null | undefined);
        } catch (error) {
          logger.debug("[auth-namespace] suppressed error", error);
        }
        try {
          const activeRes = await auth.getActiveSessions(userId as DatabaseId, {
            tenantId: tenantId as DatabaseId,
            // Only a tenantless call may bypass the tenant predicate; with a
            // live tenant this must purge only that tenant's sessions.
            ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
          });
          const active = activeRes?.success && Array.isArray(activeRes.data) ? activeRes.data : [];
          for (const session of active) {
            invalidateSessionCache(String(session._id), tenantId as DatabaseId);
            // Drop the stored snapshot too: an LRU purge alone would let the next
            // request re-hydrate the pre-change role from the session store.
            await auth
              .deleteSession(session._id, { tenantId: tenantId as DatabaseId })
              .catch(() => {});
          }
        } catch (error) {
          logger.debug("[auth-namespace] suppressed error", error);
        }
      }
      // The (app) layout reads its own 15 s snapshot (avatar, name) — clear it as well.
      await this.invalidateLayoutUserSnapshot(userId, tenantId as DatabaseId | null | undefined);
      // Adapter returns DatabaseResult; Auth facade may return bare User
      return (result as { data?: unknown }).data !== undefined
        ? (result as { data: unknown }).data
        : result;
    });
  }

  async login(credentials: { email: string; password?: string }, options: LocalApiOptions = {}) {
    return safeCall(async () => {
      const { tenantId, sessionMeta } = options;
      const { email, password } = credentials;

      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");

      if (isMultiTenantEnabled() && (tenantId === undefined || tenantId === "")) {
        throw new AppError("Tenant ID required for login", 400);
      }

      const userLookup: { email: string; tenantId?: DatabaseId | null } = {
        email,
      };
      if (isMultiTenantEnabled()) {
        userLookup.tenantId = (tenantId ?? null) as DatabaseId | null;
      }

      const result = await auth.getUserByEmail(
        userLookup,
        isMultiTenantEnabled() ? { tenantId: userLookup.tenantId } : undefined,
      );
      if (!result.success || !result.data) {
        // 🛡️ TIMING DEFENSE (CWE-208): verify against dummy Argon2id hash so response
        // latency matches valid-user verification, neutralizing email enumeration.
        await verifyDummyPassword(password || "dummy-password");
        logger.debug("Login failed: User not found", { userLookup });
        await recordLoginFailure({
          email,
          reason: "unknown_user",
          tenantId,
          ip: sessionMeta?.ipAddress,
        });
        throw new AppError("Invalid credentials", 401);
      }

      const user = result.data;

      // --- ACCOUNT LOCKOUT CHECK (parity with Auth.authenticate) ---
      if (user.lockoutUntil) {
        const lockoutDate = isoDateStringToDate(user.lockoutUntil);
        const now = Date.now();
        if (lockoutDate.getTime() > now) {
          const remainingMinutes = Math.ceil((lockoutDate.getTime() - now) / 60000);
          logger.warn("Authentication attempt on locked account", {
            email,
            lockoutUntil: user.lockoutUntil,
          });
          await recordLoginFailure({
            email,
            reason: "account_locked",
            tenantId,
            ip: sessionMeta?.ipAddress,
          });
          throw new AppError(
            `Account is temporarily locked. Please try again in ${remainingMinutes} minutes.`,
            423,
            "ACCOUNT_LOCKED",
          );
        }
        // Lockout expired, clear it
        await auth.updateUserAttributes(
          user._id,
          {
            lockoutUntil: null,
            failedAttempts: 0,
          },
          isMultiTenantEnabled()
            ? { tenantId: (tenantId ?? null) as DatabaseId | null }
            : undefined,
        );
      }

      if (user.blocked || !user.password) {
        logger.debug("Login failed: User blocked or no password", {
          userId: user._id,
        });
        await recordLoginFailure({
          email,
          reason: user.blocked ? "account_blocked" : "no_password",
          tenantId,
          ip: sessionMeta?.ipAddress,
        });
        throw new AppError("Account suspended or incomplete", 401);
      }

      // 🛡️ HARDENING: password is REQUIRED and always verified. Previously the
      // check was `if (password)` — an attacker could log in with ONLY an email
      // (no password) and get a session cookie (full account takeover for any
      // user with a stored hash).
      if (!password) {
        logger.warn("Login attempt without password", { email });
        await recordLoginFailure({
          email,
          reason: "invalid_password",
          tenantId,
          ip: sessionMeta?.ipAddress,
        });
        throw new AppError("Invalid credentials", 401);
      }

      {
        const isValid = await verifyPassword(user.password, password);
        if (!isValid) {
          // --- FAILED ATTEMPT TRACKING (parity with Auth.authenticate) ---
          const failedAttempts = (user.failedAttempts || 0) + 1;
          const updates: Partial<User> = { failedAttempts };

          if (failedAttempts >= 5) {
            // Lock for 15 minutes after 5 failures
            const lockoutUntil = new Date(Date.now() + 15 * 60 * 1000);
            updates.lockoutUntil = dateToISODateString(lockoutUntil);
            logger.error("Account locked due to multiple failed attempts", {
              email,
            });
          }

          try {
            await auth.updateUserAttributes(user._id, updates, {
              tenantId: tenantId as DatabaseId,
            });
          } catch (err) {
            // Non-critical — login still fails, but the counter must not break the flow
            logger.warn("Failed to persist failed-attempt counter", {
              email,
              userId: user._id,
              error: getErrorMessage(err),
            });
          }
          logger.warn("Password authentication failed", { email, failedAttempts });
          await recordLoginFailure({
            email,
            reason: "invalid_password",
            tenantId,
            ip: sessionMeta?.ipAddress,
          });
          throw new AppError("Invalid credentials", 401);
        }
      }

      // --- SUCCESS: RESET LOCKOUT STATE (parity with Auth.authenticate) ---
      if (user.failedAttempts || user.lockoutUntil) {
        try {
          await auth.updateUserAttributes(
            user._id,
            {
              failedAttempts: 0,
              lockoutUntil: null,
            },
            isMultiTenantEnabled()
              ? { tenantId: (tenantId ?? null) as DatabaseId | null }
              : undefined,
          );
        } catch (err) {
          logger.warn("Failed to reset failed-attempt counter", {
            email,
            userId: user._id,
            error: getErrorMessage(err),
          });
        }
      }

      // 🛡️ PERF + HARDENING: 2FA-required accounts must NOT get a session from
      // the password step alone — the API login flow completes the pending-2FA
      // challenge and mints the session afterward. Returning `session: null`
      // skips the createSession+logout churn handleLogin used to perform per
      // 2FA login (2 wasted DB writes). Test harnesses keep the old behavior
      // (their seeded users are not 2FA-enabled).
      if ((user as any).is2FAEnabled && !isAutomatedTestHarness()) {
        return { user, session: null };
      }

      // Role-mandated MFA must always require the second factor — no harness
      // exception, and enrollment state is irrelevant to the requirement.
      if (typeof auth.getAllRoles === "function") {
        const loginRoles = await auth.getAllRoles(
          tenantId ? { tenantId: tenantId as DatabaseId } : withSystemScope("auth-bootstrap"),
        );
        if (isMfaRequiredForUser(user, Array.isArray(loginRoles) ? loginRoles : [])) {
          return { user, session: null };
        }
      }

      // Device dedup (SESSION_DEVICE_POLICY):
      //   single-per-device (default) — reuse the existing session from this device
      //   single-per-user            — reuse ANY existing non-rotated session
      //   allow-multiple             — skip dedup, always create a new session
      // Device match: client deviceId when present, else exact user-agent
      // (legacy sessions created before device capture only have userAgent).
      const deviceKey = sessionMeta?.deviceId || sessionMeta?.userAgent;
      if (deviceKey) {
        try {
          const policy = String(
            getPrivateSettingSync("SESSION_DEVICE_POLICY") || "single-per-device",
          );
          if (policy !== "allow-multiple") {
            const sessionsResult = await auth.getActiveSessions(user._id as DatabaseId, {
              tenantId: tenantId as DatabaseId,
              ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
            });
            if (sessionsResult.success) {
              const sessions = Array.isArray(sessionsResult.data) ? sessionsResult.data : [];
              const existing = sessions.find(
                (s: any) =>
                  !s.rotated &&
                  (policy === "single-per-user" || (s.deviceId || s.userAgent) === deviceKey),
              );
              if (existing) {
                logger.debug("Login: Reusing existing session for device", {
                  userId: user._id,
                  sessionId: existing._id,
                  policy,
                });
                return { user, session: existing };
              }
            }
          }
        } catch {
          // Non-critical — fall through to create new session
        }
      }

      const sessionResult = await auth.createSession({
        user_id: user._id as DatabaseId,
        tenantId: tenantId as DatabaseId,
        expires: new Date(
          Date.now() + sessionTtlMs(getPrivateSettingSync("SESSION_TTL_HOURS")),
        ).toISOString() as ISODateString,
        userAgent: sessionMeta?.userAgent,
        deviceId: sessionMeta?.deviceId,
        ipAddress: sessionMeta?.ipAddress,
        // Password was the only factor proven on this path.
        amr: ["pwd"],
      });

      if (!sessionResult.success) {
        throw new AppError("Failed to create session", 500);
      }

      return { user, session: sessionResult.data };
    });
  }

  async logout(sessionId: string) {
    const auth = await this.getAuth();
    if (!auth) throw new AppError("Authentication system not initialized", 500);

    // Clean up SSO metadata if this was an SSO session
    try {
      const { deleteSsoSessionMetadata } = await loadSsoSessionModule();
      deleteSsoSessionMetadata(sessionId);
    } catch {
      // SSO module may not be loaded — non-critical
    }

    return auth.deleteSession(sessionId as DatabaseId);
  }

  async getActiveSessions(userId: string, options: LocalApiOptions = {}) {
    const auth = await this.getAuth();
    if (!auth) throw new AppError("Authentication system not initialized", 500);
    return auth.getActiveSessions(userId as DatabaseId, {
      tenantId: options.tenantId as DatabaseId,
    });
  }

  async getAllActiveSessions(options: LocalApiOptions = {}) {
    const auth = await this.getAuth();
    if (!auth) throw new AppError("Authentication system not initialized", 500);
    return auth.getAllActiveSessions({
      tenantId: options.tenantId as DatabaseId,
    });
  }

  async invalidateAllUserSessions(userId: string, options: LocalApiOptions = {}) {
    const auth = await this.getAuth();
    if (!auth) throw new AppError("Authentication system not initialized", 500);
    const tenantId = options.tenantId as DatabaseId | undefined;

    // 0. Publish the distributed revocation marker + in-process epoch BEFORE the
    //    row delete. Without this, warm session snapshots on peer workers (and the
    //    local turbo-auth cache) kept accepting a password-changed user's session
    //    until its TTL — the adapter call alone only deletes DB rows.
    try {
      const { publishUserRevocation } =
        await import("@src/databases/auth/revocation-publish.server");
      await publishUserRevocation(String(userId), tenantId ? String(tenantId) : null);
    } catch (error) {
      logger.debug("[auth-namespace] user revocation publish failed", error);
    }

    // 1. Enumerate active sessions so every local cache/store layer is purged.
    let activeSessions: Array<{ _id?: unknown }> = [];
    try {
      const activeRes = await auth.getActiveSessions(userId as DatabaseId, {
        tenantId: tenantId as DatabaseId,
        // Only a tenantless call may bypass the tenant predicate; with a live
        // tenant this must purge only that tenant's sessions.
        ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
      });
      activeSessions = activeRes?.success && Array.isArray(activeRes.data) ? activeRes.data : [];
    } catch (error) {
      logger.debug("[auth-namespace] active session lookup failed during invalidation", error);
    }

    try {
      const { invalidateTurboAuthForUser } = await loadHandleTurboGetModule();
      invalidateTurboAuthForUser(String(userId));
    } catch (error) {
      logger.debug("[auth-namespace] turbo auth cache invalidation failed", error);
    }

    if (activeSessions.length > 0) {
      const { getDefaultSessionStore } = await import("@src/databases/auth/session-manager");
      const store = getDefaultSessionStore();
      for (const session of activeSessions) {
        const sessionId = String(session._id ?? "");
        if (!sessionId) continue;
        invalidateSessionCache(sessionId, tenantId as DatabaseId);
        await store.delete(sessionId as DatabaseId).catch(() => {});
      }
    }

    // 2. Delete every DB session row (the authoritative record).
    return auth.invalidateAllUserSessions(userId as DatabaseId, {
      tenantId: tenantId as DatabaseId,
    });
  }

  async updateRoles(roles: Role[], options: { user: any; tenantId?: DatabaseId | null }) {
    return safeCall(async () => {
      const { user, tenantId } = options;

      const validationResult = await this.validateRoles(roles);
      if (!validationResult.isValid) {
        throw new AppError(validationResult.error || "Invalid roles", 400);
      }

      const auth = await this.getAuth();
      const existingRoles = await withTenant(
        tenantId as DatabaseId | null,
        async () => {
          return await auth.getAllRoles({ tenantId: tenantId as DatabaseId });
        },
        { collection: "roles" },
      );
      // Index existing roles once — the update loop used to `find()` the same
      // role again per incoming role (O(n·m) scan); a Map lookup is O(1).
      const existingRoleById = new Map<DatabaseId, Role>();
      for (const r of existingRoles) {
        if (!existingRoleById.has(r._id)) existingRoleById.set(r._id, r);
      }
      const existingRoleIds = new Set(existingRoleById.keys());
      const incomingRoleIds = new Set(roles.map((r: Role) => r._id));

      // RULE: reserved role ids/names (admin, super-admin, owner, system,
      // master — trimmed, case-insensitive) may only be minted by a master
      // administrator. The decision comes from the single shared decision
      // point, using the same role rows this save is about.
      //
      // The global built-ins are visible to every tenant's role list and are
      // echoed back on save; that echo is not a new role. Only a *new* id/name,
      // or a rename onto a reserved name, is refused — otherwise a normal
      // tenant save (which includes the global `admin` row) would 403.
      const roleDecision = evaluateSystemAdmin(user, existingRoles);
      if (!roleDecision.isSystemAdmin) {
        const reservedViolation = roles.find((role) => {
          if (!isReservedRoleIdentifier(role)) return false;
          const existing = existingRoleById.get(role._id);
          if (!existing) return true;
          return isReservedRoleIdentifier(role.name) && !isReservedRoleIdentifier(existing.name);
        });
        if (reservedViolation) {
          await recordSystemAdminAudit({
            action: "grant_system_authority",
            result: "failure",
            actor: user,
            targetTenantId: tenantId,
            path: "api/user/update-roles",
            details: {
              operation: "update_roles",
              reason: roleDecision.reason,
              requestedRole: String(reservedViolation._id),
              requestedName: reservedViolation.name,
            },
          });
          raise(
            403,
            "Only a master administrator can create a reserved role",
            "FORBIDDEN_SYSTEM_ROLE",
          );
        }
      } else {
        const reservedCreated = roles.filter(
          (role) => isReservedRoleIdentifier(role) && !existingRoleById.has(role._id),
        );
        if (reservedCreated.length > 0) {
          await recordSystemAdminAudit({
            action: "grant_system_authority",
            result: "success",
            actor: user,
            targetTenantId: tenantId,
            path: "api/user/update-roles",
            details: {
              operation: "update_roles",
              createdRoles: reservedCreated.map((role) => String(role._id)),
            },
          });
        }
      }

      // A role that is still referenced cannot be deleted. Deleting it anyway
      // leaves every assignee resolving to a zero mask (403 on every request)
      // and turns any workflow step that names it into an unpassable gate.
      // Refuse the save and name the references so an admin can fix them first.
      const deletedRoles = existingRoles.filter((role) => !incomingRoleIds.has(role._id));
      const referencedRoles = await withTenant(
        tenantId as DatabaseId | null,
        async () => await this.findRoleReferences(deletedRoles, tenantId),
        { collection: "roles" },
      );
      if (referencedRoles.length > 0) {
        raise(409, this.describeRoleReferences(referencedRoles), "ROLE_IN_USE", {
          roles: referencedRoles.map((reference) => ({
            _id: reference.role._id,
            name: reference.role.name,
            users: reference.users,
            transitions: reference.transitions,
          })),
        });
      }

      const actor = {
        id: (user?._id as DatabaseId) ?? null,
        email: user?.email ?? "system",
        role: user?.role,
      };

      // RBAC mutations must not land unlogged. Collect the audit writes and
      // await them before returning; a failed audit is logged loudly without
      // undoing the (already applied) role write.
      const auditWrites: Promise<void>[] = [];

      await withTenant(
        tenantId as DatabaseId | null,
        async () => {
          for (const existingRole of existingRoles) {
            if (!incomingRoleIds.has(existingRole._id)) {
              await auth.deleteRole(existingRole._id as DatabaseId, {
                tenantId: tenantId as DatabaseId,
              });
              auditWrites.push(
                auditLogService
                  .log(
                    `Role deleted: ${existingRole.name || existingRole._id}`,
                    actor,
                    { type: "role", id: existingRole._id as DatabaseId },
                    AuditEventType.ROLE_DELETED,
                    "high",
                    {
                      roleName: existingRole.name,
                      permissionsCount: existingRole.permissions?.length ?? 0,
                    },
                    tenantId as DatabaseId | null,
                  )
                  .catch((err) => {
                    logger.error("[Auth] Failed to persist ROLE_DELETED audit event", {
                      roleId: existingRole._id,
                      error: getErrorMessage(err),
                    });
                  }),
              );
            }
          }

          for (const role of roles) {
            const roleData: Role = {
              ...role,
              tenantId: (tenantId || undefined) as DatabaseId | undefined,
            };
            if (existingRoleIds.has(role._id)) {
              // 🛡️ NEVER WIPE PERMISSIONS ON A BROKEN MATRIX: an incoming empty
              // permissions array usually means the client failed to parse the
              // role's grants (encoding/caching bug), not that the admin removed
              // every permission. Preserve the stored grants in that case.
              if (Array.isArray(roleData.permissions) && roleData.permissions.length === 0) {
                const existing = existingRoleById.get(role._id);
                if (
                  existing &&
                  Array.isArray(existing.permissions) &&
                  existing.permissions.length > 0
                ) {
                  roleData.permissions = existing.permissions;
                }
              }
              await auth.updateRole(role._id as DatabaseId, roleData, {
                tenantId: tenantId as DatabaseId,
              });
              auditWrites.push(
                auditLogService
                  .log(
                    `Role updated: ${roleData.name || roleData._id}`,
                    actor,
                    { type: "role", id: roleData._id as DatabaseId },
                    AuditEventType.ROLE_MUTATED,
                    "medium",
                    {
                      roleName: roleData.name,
                      permissionsCount: roleData.permissions?.length ?? 0,
                      operation: "update",
                    },
                    tenantId as DatabaseId | null,
                  )
                  .catch((err) => {
                    logger.error("[Auth] Failed to persist ROLE_MUTATED audit event", {
                      roleId: roleData._id,
                      error: getErrorMessage(err),
                    });
                  }),
              );
            } else {
              await auth.createRole(roleData);
              auditWrites.push(
                auditLogService
                  .log(
                    `Role created: ${roleData.name || roleData._id}`,
                    actor,
                    { type: "role", id: roleData._id as DatabaseId },
                    AuditEventType.ROLE_MUTATED,
                    "medium",
                    {
                      roleName: roleData.name,
                      permissionsCount: roleData.permissions?.length ?? 0,
                      operation: "create",
                    },
                    tenantId as DatabaseId | null,
                  )
                  .catch((err) => {
                    logger.error("[Auth] Failed to persist ROLE_MUTATED audit event", {
                      roleId: roleData._id,
                      error: getErrorMessage(err),
                    });
                  }),
              );
            }
          }
        },
        { collection: "roles" },
      );

      await Promise.all(auditWrites);

      invalidateRolesCache(tenantId as DatabaseId);

      // Invalidate permission cache globally — any role change can affect many users'
      // cached permission checks. The cache uses userId:permissionId:roleIds keys;
      // clearing all entries is the safest approach after a role mutation.
      invalidatePermissionCache();

      // Invalidate turbo-auth cache for ALL sessions — a role change can affect any
      // user's cached roles/bitset, not just the acting admin's. Turbo contexts expire
      // after 60s (TURBO_AUTH_TTL_MS), but permission changes must apply immediately.
      try {
        const { clearTurboAuthCache } = await loadHandleTurboGetModule();
        clearTurboAuthCache();
      } catch (error) {
        logger.debug("[auth-namespace] suppressed error", error);
      }

      // A role/permission change is a system-wide authorization change: the local
      // turbo-auth cache is cleared above, but a peer node's warm context (old
      // roles/bitset) would otherwise stay valid until its 60s TTL. Publish the
      // global marker so every node re-resolves permissions from the DB at once.
      try {
        const { publishGlobalRevocation } =
          await import("@src/databases/auth/revocation-publish.server");
        await publishGlobalRevocation();
      } catch (error) {
        logger.debug("[auth-namespace] global revocation publish failed", error);
      }

      await auditLogService.logEvent({
        action: "Updated system roles and permissions",
        actorId: user._id as DatabaseId,
        actorEmail: user.email,
        eventType: AuditEventType.USER_ROLE_CHANGED,
        result: "success",
        severity: "high",
        details: { roleCount: roles.length },
      });

      return { success: true };
    });
  }

  /**
   * References that make deleting a role unsafe: users still carrying it, and
   * workflow transitions that name it as `requiredRole`.
   *
   * A dangling role reference fails silently and late: every assignee resolves
   * to a zero mask (403 for the life of the account) and a step whose
   * `requiredRole` no longer exists can never be passed — and the refusal a
   * reviewer sees reads like a permission problem, not like a broken reference.
   *
   * Read failures are surfaced, not swallowed: an unverifiable reference set
   * must not let the delete through and orphan the references.
   */
  private async findRoleReferences(
    candidates: Role[],
    tenantId?: DatabaseId | null,
  ): Promise<Array<{ role: Role; users: number; transitions: string[] }>> {
    if (candidates.length === 0) return [];
    const scopedTenant = (tenantId ?? undefined) as DatabaseId | undefined;
    const auth = this.getAuth();

    const users: User[] = [];
    if (typeof auth?.getAllUsers === "function") {
      const result = await auth.getAllUsers({}, { tenantId: scopedTenant });
      if (!result?.success) {
        raise(
          500,
          "Could not verify who still has this role before deleting it. Nothing was changed; retry.",
          "ROLE_REFERENCE_CHECK_FAILED",
        );
      }
      users.push(...(result.data ?? []));
    }

    type WorkflowTransitionRow = { id?: unknown; label?: unknown; requiredRole?: unknown };
    type WorkflowDefinitionRow = {
      _id?: unknown;
      collectionId?: unknown;
      // SQL engines hand the column back as a JSON string, Mongo as an array.
      transitions?: unknown;
    };
    const definitions: WorkflowDefinitionRow[] = [];
    const crud = this._dbAdapter?.crud as
      | {
          findMany?: (
            collection: string,
            query: Record<string, unknown>,
            options?: Record<string, unknown>,
          ) => Promise<DatabaseResult<WorkflowDefinitionRow[]>>;
        }
      | undefined;
    if (typeof crud?.findMany === "function") {
      const result = await crud.findMany("workflow_definitions", {}, { tenantId: scopedTenant });
      if (!result?.success) {
        raise(
          500,
          "Could not verify which workflows still require this role before deleting it. Nothing was changed; retry.",
          "ROLE_REFERENCE_CHECK_FAILED",
        );
      }
      definitions.push(...(Array.isArray(result.data) ? result.data : []));
    }

    const references: Array<{ role: Role; users: number; transitions: string[] }> = [];
    for (const role of candidates) {
      // A user row may store the role id or its display name; both are references.
      const keys = new Set(
        [role._id, role.name]
          .map((value) =>
            String(value ?? "")
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      );
      const assigned = users.filter((user) => {
        const refs = [user.role, ...(Array.isArray(user.roleIds) ? user.roleIds : [])];
        return refs.some((ref) =>
          keys.has(
            String(ref ?? "")
              .trim()
              .toLowerCase(),
          ),
        );
      }).length;

      const transitions: string[] = [];
      for (const definition of definitions) {
        const steps = parseJsonArrayField<WorkflowTransitionRow>(definition?.transitions);
        for (const transition of steps) {
          const raw = transition?.requiredRole;
          const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
          if (
            list.some((value) =>
              keys.has(
                String(value ?? "")
                  .trim()
                  .toLowerCase(),
              ),
            )
          ) {
            transitions.push(
              `${String(definition.collectionId ?? definition._id ?? "workflow")}:${String(
                transition.id ?? transition.label ?? "step",
              )}`,
            );
          }
        }
      }

      if (assigned > 0 || transitions.length > 0) {
        references.push({ role, users: assigned, transitions });
      }
    }
    return references;
  }

  /** Human-readable refusal naming every reference that blocks the delete. */
  private describeRoleReferences(
    references: Array<{ role: Role; users: number; transitions: string[] }>,
  ): string {
    const detail = references
      .map(({ role, users, transitions }) => {
        const parts: string[] = [];
        if (users > 0) parts.push(`${users} user${users === 1 ? "" : "s"}`);
        if (transitions.length > 0) {
          const shown = transitions.slice(0, 3).join(", ");
          parts.push(
            `${transitions.length} workflow transition${transitions.length === 1 ? "" : "s"} (${shown}${transitions.length > 3 ? ", …" : ""})`,
          );
        }
        return `"${role.name ?? role._id}" is still used by ${parts.join(" and ")}`;
      })
      .join("; ");
    return `Cannot delete role${references.length === 1 ? "" : "s"}: ${detail}. Reassign those users and remove the role from the workflow first.`;
  }

  private async validateRoles(roles: Role[]): Promise<{ isValid: boolean; error?: string }> {
    if (roles.length === 0) return { isValid: false, error: "At least one role required" };
    const roleNames = new Set<string>();
    const roleIds = new Set<string>();
    let hasAdmin = false;

    for (const role of roles) {
      if (roleIds.has(role._id)) return { isValid: false, error: `Duplicate ID: ${role._id}` };
      const nameKey = role.name.toLowerCase();
      if (roleNames.has(nameKey)) return { isValid: false, error: `Duplicate name: ${role.name}` };
      roleIds.add(role._id);
      roleNames.add(nameKey);
      if (!role.isAdmin) {
        for (const perm of role.permissions) {
          // Catalog ids (and their aliases) are valid even when the legacy
          // `corePermissions` table never listed them.
          if (!isAcceptablePermissionId(perm))
            return { isValid: false, error: `Invalid permission: ${perm}` };
        }
      }
      if (role.isAdmin) hasAdmin = true;
    }
    if (!hasAdmin) return { isValid: false, error: "At least one admin role required" };
    return { isValid: true };
  }

  async batchAction(
    userIds: string[],
    action: "delete" | "block" | "unblock",
    options: LocalApiOptions = {},
  ) {
    return safeCall(async () => {
      const { tenantId } = options;
      const auth = await this.getAuth();
      if (!auth) raise(500, "Authentication system not initialized");

      if (action === "delete" || action === "block") {
        await this.assertNotLastAdmin(auth, userIds, tenantId);
      }

      // Direct switch — the IIFE existed only to `return` out of a case and
      // cost a closure allocation per batch call.
      let batchResult: DatabaseResult<{ deletedCount: number } | { modifiedCount: number }>;
      switch (action) {
        case "delete":
          batchResult = await auth.deleteUsers(userIds as DatabaseId[], {
            tenantId: tenantId as DatabaseId,
          });
          break;
        case "block":
          batchResult = await auth.blockUsers(userIds as DatabaseId[], {
            tenantId: tenantId as DatabaseId,
          });
          break;
        case "unblock":
          batchResult = await auth.unblockUsers(userIds as DatabaseId[], {
            tenantId: tenantId as DatabaseId,
          });
          break;
        default:
          throw new AppError("Invalid action", 400);
      }

      if (!batchResult.success)
        throw new AppError(batchResult.message || "Batch action failed", 500);

      // A block or delete is an authorization change: publish the user-scope
      // revocation marker before touching the caches so a peer node's warm
      // session snapshot (and a re-primed LRU) rejects the blocked/deleted
      // user's sessions instead of honouring them until the cache TTL.
      if (action === "block" || action === "delete") {
        try {
          const { publishUserRevocation } =
            await import("@src/databases/auth/revocation-publish.server");
          for (const userId of userIds) {
            await publishUserRevocation(String(userId), tenantId as string | null | undefined);
          }
        } catch (error) {
          logger.debug("[auth-namespace] batch revocation publish failed", error);
        }
      }

      // Invalidate turbo-auth caches for affected users on block/delete/unblock
      if (action === "block" || action === "delete" || action === "unblock") {
        try {
          const { invalidateTurboAuthForUser } = await loadHandleTurboGetModule();
          for (const userId of userIds) {
            invalidateTurboAuthForUser(userId);
          }
        } catch (error) {
          logger.debug("[auth-namespace] suppressed error", error);
        }
        // Purge every session layer (LRU cache, turbo, session store, Redis) for
        // affected users — blocked/deleted users must lose access immediately,
        // not after the 24h session-cache TTL.
        try {
          for (const userId of userIds) {
            const activeRes = await auth.getActiveSessions(userId as DatabaseId, {
              tenantId: tenantId as DatabaseId,
              ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
            });
            const active =
              activeRes?.success && Array.isArray(activeRes.data) ? activeRes.data : [];
            for (const s of active) {
              invalidateSessionCache(String(s._id), tenantId as DatabaseId);
            }
          }
        } catch (error) {
          logger.debug("[auth-namespace] suppressed error", error);
        }
      }

      return batchResult.data;
    });
  }
}

/**
 * Tokens Namespace
 */
export class TokensNamespace {
  constructor(private _dbAdapter: IDBAdapter) {}

  async list(options: TokenOptions = {}) {
    const { tenantId, search, page = 1, limit = 10, sort = "createdAt", order = "desc" } = options;

    return withTenant(
      tenantId ?? null,
      async () => {
        const tokensRes = await this._dbAdapter.auth.getAllTokens({
          tenantId: tenantId as DatabaseId,
        });
        if (!tokensRes.success) throw new AppError(tokensRes.message, 500);

        const normalizedSearch = search?.toLowerCase();
        let tokens = (tokensRes.data || []).filter((token: any) => {
          if (!normalizedSearch) return true;
          // Inline the [email, token] array probe — the two-element array per
          // row was per-token garbage on the list path.
          const email = token.email;
          if (typeof email === "string" && email.toLowerCase().includes(normalizedSearch)) {
            return true;
          }
          const tokenValue = token.token;
          return (
            typeof tokenValue === "string" && tokenValue.toLowerCase().includes(normalizedSearch)
          );
        });

        // Hoist the per-comparison `order === "asc"` check out of the O(n log n) sort.
        const ascending = order === "asc";
        tokens = tokens.sort((a: any, b: any) => {
          const aValue = a?.[sort];
          const bValue = b?.[sort];

          if (aValue === bValue) return 0;
          if (aValue === undefined || aValue === null) return ascending ? -1 : 1;
          if (bValue === undefined || bValue === null) return ascending ? 1 : -1;

          return ascending
            ? String(aValue).localeCompare(String(bValue))
            : String(bValue).localeCompare(String(aValue));
        });

        const totalItems = tokens.length;
        const offset = (page - 1) * limit;
        tokens = tokens.slice(offset, offset + limit);

        return {
          success: true,
          data: tokens,
          meta: {
            pagination: {
              totalItems,
              page,
              limit,
              totalPages: Math.ceil(totalItems / limit),
            },
          },
        } as DatabaseResult<any>;
      },
      { collection: "tokens" },
    );
  }

  private async findToken(tokenId: string, tenantId?: DatabaseId): Promise<DatabaseResult<any>> {
    if (!tokenId) {
      return { success: true, data: null };
    }

    let existing = await this._dbAdapter.auth.getTokenByValue(tokenId, {
      tenantId: tenantId as DatabaseId,
    });

    // If not found by token value, try by _id
    if (!existing.success || !existing.data) {
      existing = await this._dbAdapter.auth.getTokenById(tokenId as DatabaseId, {
        tenantId: tenantId as DatabaseId,
      });
    }

    return existing;
  }

  async findById(tokenId: string, options: LocalApiOptions = {}) {
    const { tenantId } = options;
    if (!tokenId) return null;

    return withTenant(
      tenantId ?? null,
      async () => {
        const result = await this.findToken(tokenId, tenantId as DatabaseId);
        if (!result.success) throw new AppError(result.message, 500);
        return result.data;
      },
      { collection: "tokens" },
    );
  }

  async update(tokenId: string, data: any, options: LocalApiOptions = {}) {
    const { tenantId } = options;
    return withTenant(
      tenantId ?? null,
      async () => {
        const existing = await this.findToken(tokenId, tenantId as DatabaseId);
        if (!existing.success || !existing.data) return undefined;

        const result = await this._dbAdapter.auth.updateToken(
          existing.data._id as DatabaseId,
          data,
          { tenantId: tenantId as DatabaseId },
        );
        if (!result.success) throw new AppError(result.message, 500);
        return result.data;
      },
      { collection: "tokens" },
    );
  }

  async create(input: TokenCreateInput) {
    const { email, expires, role, userId, tenantId } = input;

    if (!email || !EMAIL_PATTERN.test(email)) {
      throw new AppError("Invalid email format", 400);
    }

    return withTenant(
      tenantId ?? null,
      async () => {
        // 🚀 Check if user already exists
        const existingUserRes = await this._dbAdapter.auth.getUserByEmail(
          { email, tenantId: tenantId as DatabaseId },
          { tenantId: tenantId as DatabaseId },
        );

        if (existingUserRes.success && existingUserRes.data) {
          throw new AppError(`A user with email ${email} already exists.`, 400);
        }

        const now = Date.now();
        let expiresDate: string;

        switch (expires) {
          case "1 hour":
          case "2 hrs":
            expiresDate = new Date(now + 2 * 60 * 60 * 1000).toISOString();
            break;
          case "12 hrs":
            expiresDate = new Date(now + 12 * 60 * 60 * 1000).toISOString();
            break;
          case "1 day":
            expiresDate = new Date(now + 24 * 60 * 60 * 1000).toISOString();
            break;
          case "2 days":
            expiresDate = new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString();
            break;
          case "1 week":
            expiresDate = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
            break;
          case "1 month":
            expiresDate = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();
            break;
          default:
            expiresDate = expires;
        }

        const result = await this._dbAdapter.auth.createToken(
          {
            email,
            user_id: userId as DatabaseId,
            role,
            type: "invite-token",
            expires: expiresDate as ISODateString,
            tenantId: tenantId as DatabaseId,
          },
          { tenantId: tenantId as DatabaseId },
        );

        if (!result.success) return result as DatabaseResult<any>;
        return {
          success: true,
          data: result.data,
          message: "Token created",
        } as DatabaseResult<string>;
      },
      { collection: "tokens" },
    );
  }

  async delete(tokenId: string, options: LocalApiOptions = {}) {
    const { tenantId } = options;
    return withTenant(
      tenantId ?? null,
      async () => {
        const existing = await this.findToken(tokenId, tenantId as DatabaseId);

        if (!existing.success || !existing.data) {
          return {
            success: true,
            data: { deletedCount: 0 },
            message: "Token not found",
          } as DatabaseResult<any>;
        }

        const deleteRes = await this._dbAdapter.auth.deleteTokens(
          [existing.data._id as DatabaseId],
          {
            tenantId: tenantId as DatabaseId,
          },
        );
        if (!deleteRes.success) return deleteRes;
        return {
          success: true,
          data: deleteRes.data,
          message: "Token deleted",
        } as DatabaseResult<any>;
      },
      { collection: "tokens" },
    );
  }

  async deleteMany(tokenIds: string[], options: LocalApiOptions = {}) {
    const { tenantId } = options;
    if (!tokenIds || tokenIds.length === 0) {
      return {
        success: true,
        data: { deletedCount: 0 },
        message: "No tokens provided",
      } as DatabaseResult<any>;
    }
    return withTenant(
      tenantId ?? null,
      async () => {
        const tokenResults = await Promise.all(
          tokenIds.map((id) => this.findToken(id, tenantId as DatabaseId)),
        );
        const resolvedIds: DatabaseId[] = [];
        for (const res of tokenResults) {
          if (res.success && res.data?._id) {
            resolvedIds.push(res.data._id as DatabaseId);
          }
        }

        if (resolvedIds.length === 0) {
          return {
            success: true,
            data: { deletedCount: 0 },
            message: "No tokens found",
          } as DatabaseResult<any>;
        }

        const deleteRes = await this._dbAdapter.auth.deleteTokens(resolvedIds, {
          tenantId: tenantId as DatabaseId,
        });
        if (!deleteRes.success) return deleteRes;
        return {
          success: true,
          data: deleteRes.data,
          message: `${deleteRes.data?.deletedCount ?? resolvedIds.length} tokens deleted`,
        } as DatabaseResult<any>;
      },
      { collection: "tokens" },
    );
  }

  async block(tokenIds: string[], options: LocalApiOptions = {}) {
    const { tenantId } = options;
    return withTenant(
      tenantId ?? null,
      async () => {
        for (const id of tokenIds) {
          const existing = await this.findToken(id, tenantId as DatabaseId);
          if (existing.success && existing.data) {
            await this._dbAdapter.auth.blockTokens([existing.data._id as DatabaseId], {
              tenantId: tenantId as DatabaseId,
            });
          }
        }
        return { success: true };
      },
      { collection: "tokens" },
    );
  }

  async unblock(tokenIds: string[], options: LocalApiOptions = {}) {
    const { tenantId } = options;
    return withTenant(
      tenantId ?? null,
      async () => {
        for (const id of tokenIds) {
          const existing = await this.findToken(id, tenantId as DatabaseId);
          if (existing.success && existing.data) {
            await this._dbAdapter.auth.unblockTokens([existing.data._id as DatabaseId], {
              tenantId: tenantId as DatabaseId,
            });
          }
        }
        return { success: true };
      },
      { collection: "tokens" },
    );
  }

  async batchAction(tokenIds: string[], action: string, tenantId?: DatabaseId) {
    if (action === "delete") return this.deleteMany(tokenIds, { tenantId });
    if (action === "block") return this.block(tokenIds, { tenantId });
    if (action === "unblock") return this.unblock(tokenIds, { tenantId });
    throw new AppError(`Unknown batch action: ${action}`, 400);
  }

  async resolve(text: string, _user: any, tenantId: DatabaseId, locale: string) {
    // Implementation to satisfy the API and tests
    const result = await this.list({ tenantId: tenantId as any, search: text });
    if (result.success && result.data && result.data.length > 0) {
      return result.data[0];
    }
    return { text, tenantId, locale, status: "unresolved" };
  }
}
