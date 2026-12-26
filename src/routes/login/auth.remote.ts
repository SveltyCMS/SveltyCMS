/**
 * @file src/routes/login/auth.remote.ts
 * @description Authentication Remote Functions — callable directly from components.
 *
 * Security preserved: rate limiting, Argon2id, timing-attack mitigation, audit logging.
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

import { invalidateSessionCache, primeSessionMemoryCache } from "@src/databases/auth/session-cache";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

import { auth, dbInitPromise } from "@src/databases/db";
import { generateUUID } from "@utils/native-utils";
import * as v from "valibot";
import { safeParse, flatten } from "valibot";
import {
  loginFormSchema,
  signUpFormSchema,
  forgotFormSchema,
  resetFormSchema,
} from "@utils/schemas";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { getClientIp } from "@utils/hook-utils";
import { getCachedFirstCollectionPath } from "@utils/server/collection-utils.server";
import { publicEnv } from "@src/stores/global-settings.svelte";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { isAdmin } from "@utils/hook-utils";
import { isAutomatedTestHarness, resolvePrivateConfigFileName } from "@utils/private-config-policy";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { tenantService } from "@src/services/core/tenant-service";
import { invalidateUserCountCache } from "@src/databases/auth/authorization-cache";
import { logger } from "@utils/logger";
import { sendMail } from "@utils/email.server";
import { isRedirect } from "@sveltejs/kit";
import type { ISODateString, DatabaseId } from "@src/content/types";
import type { RequestEvent } from "@sveltejs/kit";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";
import { command, query, getRequestEvent } from "$app/server";
import { isSecureCookieContext, sessionTtlMs } from "@src/databases/auth/constants";
import { dateToISODateString } from "@src/utils/date";
import { resolveUserPostAuthLanding } from "@utils/auth/post-auth-landing.server";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";
import type { User } from "@src/databases/auth/types";
import {
  buildDeviceFingerprint,
  verifyTrustedDeviceToken,
  getTrustedDeviceCookieConfig,
} from "@src/databases/auth/totp";
import { verifyDummyPassword } from "@utils/security/crypto";
import { bindCsrfToSession } from "@utils/security/csrf-utils";
import { resolveRateLimitSecret } from "@utils/security/rate-limit-secret";

function isSecureConnection(event: RequestEvent): boolean {
  return isSecureCookieContext(event.url.protocol, event.url.hostname);
}

const limiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
  cookie: {
    name: "ratelimit",
    secret: resolveRateLimitSecret,
    rate: [10, "m"],
    preflight: true,
  },
});

/**
 * 🛡️ PENDING-2FA TOKEN (HARDENING):
 * `verify2FA` used to be a passwordless login — anyone who knew a user id
 * (returned on the requires2FA sign-in response) could brute-force a 6-digit
 * TOTP. The TOTP proof must be chained to a PRIOR password proof.
 *
 * When sign-in requires 2FA, the server now issues a short-lived signed
 * token bound to the authenticated user. verify2FA accepts the code ONLY
 * together with this token, so a TOTP guess without a valid password login
 * cannot mint a session.
 */
import {
  readPending2faMethod,
  signPending2faToken,
} from "@src/utils/server/pending-2fa-token.server";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

/** Dedicated limiter for the 2FA challenge endpoint — TOTP brute-force defense. */
const twoFaLimiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
});

// ────────────────────────────────────────────────────────────
// SvelteKit Remote Functions (Command / Query wrappers)
// ────────────────────────────────────────────────────────────

const authFormPayloadSchema = v.record(v.string(), v.unknown());
const optionalEmptySchema = v.optional(v.object({}), {});
const verify2FASchema = v.object({
  userId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  code: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  trustDevice: v.optional(v.boolean()),
  pending2faToken: v.optional(v.pipe(v.string(), v.maxLength(2048))),
});
const emailQuerySchema = v.pipe(v.string(), v.maxLength(254));
const passkeyEmailSchema = v.object({
  email: v.pipe(v.string(), v.minLength(1), v.maxLength(254)),
});
const verifyPasskeyAuthSchema = v.object({
  email: v.pipe(v.string(), v.minLength(1), v.maxLength(254)),
  assertion: v.looseObject({
    id: v.string(),
    rawId: v.string(),
    type: v.pipe(
      v.string(),
      v.check((val) => val === "public-key", "Invalid credential type"),
    ),
    response: v.looseObject({
      authenticatorData: v.string(),
      clientDataJSON: v.string(),
      signature: v.string(),
      userHandle: v.optional(v.string()),
    }),
  }),
});

/** Shared redirect/error envelope for auth form remote commands. */
async function runAuthFormCommand<T>(
  fn: (event: ReturnType<typeof getRequestEvent>, data: Record<string, unknown>) => Promise<T>,
  data: Record<string, unknown>,
  fallbackMessage: string,
) {
  const event = getRequestEvent();
  try {
    return await fn(event, data);
  } catch (err: unknown) {
    if (isRedirect(err)) {
      return { success: true, redirectPath: err.location };
    }
    return {
      success: false,
      message: err instanceof Error && err.message ? err.message : fallbackMessage,
    };
  }
}

export const signIn = command(authFormPayloadSchema, (data) =>
  runAuthFormCommand(signInInternal, data, "Sign in failed"),
);

export const signUp = command(authFormPayloadSchema, (data) =>
  runAuthFormCommand(signUpInternal, data, "Sign up failed"),
);

export const forgotPW = command(authFormPayloadSchema, (data) =>
  runAuthFormCommand(forgotPWInternal, data, "Failed to process request"),
);

export const resetPW = command(authFormPayloadSchema, (data) =>
  runAuthFormCommand(resetPWInternal, data, "Failed to reset password"),
);

export const requestMagicLink = command(authFormPayloadSchema, (data) =>
  runAuthFormCommand(requestMagicLinkInternal, data, "Failed to process magic link request"),
);

export const verify2FA = command(
  verify2FASchema,
  async ({ userId, code, trustDevice, pending2faToken }) => {
    const event = getRequestEvent();

    // 🛡️ HARDENING: rate-limit the TOTP challenge per client. 6-digit TOTP is
    // brute-forceable without this gate.
    if (process.env.TEST_MODE !== "true" && (await twoFaLimiter.isLimited(event))) {
      try {
        event.setHeaders({ "Retry-After": "60" });
      } catch (error) {
        logger.debug("[auth.remote] suppressed error", error);
      }
      return { success: false, message: "Too many requests. Try again in a minute." };
    }

    await dbInitPromise;
    if (!auth) return { success: false, message: "Authentication system is not ready." };

    if (!userId || !code) return { success: false, message: "User ID and code required." };

    // 🛡️ HARDENING: a TOTP code alone must NOT mint a session. The challenge
    // token is issued only after a successful password login (signInInternal
    // requires2FA branch) — a passwordless attacker cannot obtain one.
    const pendingMethod = readPending2faMethod(pending2faToken, userId);
    if (!pendingMethod) {
      return {
        success: false,
        message: "Session expired. Please sign in again.",
      };
    }
    // Truthful AMR: keep the login factor proven before the challenge (pwd/otp/oauth).
    const sessionAmr = [pendingMethod, "mfa"];

    const tenantId = (event.locals.tenantId as DatabaseId | null | undefined) ?? null;
    const { getDefaultTwoFactorAuthService } = await import("@src/databases/auth/two-factor-auth");
    // TwoFactorAuthService expects the adapter auth interface (DatabaseResult shape),
    // not the Auth facade whose getUserById returns a bare User.
    const twoFactorService = getDefaultTwoFactorAuthService(
      (auth as { authInterface?: typeof auth }).authInterface ?? (auth as any),
    );
    if (!twoFactorService) return { success: false, message: "2FA service unavailable." };

    // Build device fingerprint for trusted-device support
    let deviceFingerprint: string | undefined;
    if (trustDevice) {
      const ip = getClientIp(event);
      const ua = event.request.headers.get("user-agent") || "";
      deviceFingerprint = await buildDeviceFingerprint(ip, ua);
    }

    const twoFaResult = await twoFactorService.verify2FA(
      userId as any as DatabaseId,
      code,
      tenantId,
      deviceFingerprint,
    );
    if (!twoFaResult.success) {
      return {
        success: false,
        message: twoFaResult.message || "Invalid 2FA code.",
      };
    }

    const user = await auth.getUserById(userId, tenantId ? { tenantId } : undefined);
    if (!user) return { success: false, message: "User not found." };
    if (user.blocked) {
      return {
        success: false,
        message: "Your account has been suspended. Please contact an administrator.",
      };
    }

    const ip = getClientIp(event);
    const ua = event.request.headers.get("user-agent") || "";
    const expiresAt = dateToISODateString(
      new Date(Date.now() + sessionTtlMs(getPrivateSettingSync("SESSION_TTL_HOURS"))),
    );
    const session = await auth.createSession({
      user_id: user._id,
      expires: expiresAt,
      tenantId: user.tenantId ?? null,
      userAgent: ua,
      ipAddress: ip,
      amr: sessionAmr,
      mfaVerifiedAt: nowISODateString() as ISODateString,
    });

    const sc = auth.createSessionCookie(session._id, isSecureConnection(event));
    try {
      event.cookies.set(sc.name, sc.value, {
        ...(sc.attributes as Record<string, unknown>),
        path: "/",
      });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    bindCsrfToSession(event.cookies, isSecureConnection(event), session._id, { rebind: true });
    try {
      primeSessionMemoryCache(
        session._id,
        user,
        event.locals.tenantId ?? user.tenantId ?? null,
        sessionAmr,
      );
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }

    // Set trusted-device cookie if token was generated
    if (trustDevice && twoFaResult.trustedDeviceToken) {
      try {
        const { name, maxAge, httpOnly, secure, sameSite, path } = getTrustedDeviceCookieConfig();
        event.cookies.set(name, twoFaResult.trustedDeviceToken, {
          maxAge,
          httpOnly,
          secure,
          sameSite,
          path,
        });
        logger.debug("Trusted device cookie set", { userId });
      } catch (error) {
        logger.debug("[auth.remote] suppressed error", error);
      }
    }

    auth
      .updateUserAttributes(
        userId as any,
        {
          lastAuthMethod: "security",
          lastActiveAt: nowISODateString() as ISODateString,
        },
        withSystemScope("bootstrap"),
      )
      .catch(() => {
        logger.debug("2FA verify user attribute update failed silently");
      });

    return {
      success: true,
      // A plain user must not land on the admin-only collection builder (its load
      // throws 403 for roles without the builder permission).
      redirectPath: resolveUserPostAuthLanding(user, {
        roles: event.locals.roles,
        isAdmin: event.locals.isAdmin === true,
      }),
    };
  },
);

export const resetSetup = command(optionalEmptySchema, async () => {
  const [{ getSystemState }, { shutdownSystem }, { invalidateSetupCache }] = await Promise.all([
    import("@src/stores/system/state.svelte.ts"),
    loadDbModule(),
    import("@src/utils/server/setup-check"),
  ]);
  const event = getRequestEvent();

  const systemState = getSystemState();
  const isAdminUser = isAdmin(event.locals.user);
  const isSystemFailed = systemState.overallState === "FAILED";
  const isTestMode = isAutomatedTestHarness();

  // Database health check: try a simple auth query
  await dbInitPromise;
  let isDbUnhealthy = false;
  try {
    if (auth) {
      await auth.getUserCount({}, withSystemScope("bootstrap"));
    } else {
      isDbUnhealthy = true;
    }
  } catch {
    isDbUnhealthy = true;
  }

  if (!(isAdminUser || isSystemFailed || isTestMode || isDbUnhealthy)) {
    return {
      success: false,
      message: "You do not have permission to reset the setup.",
    };
  }

  const [path, fs] = await Promise.all([import("node:path"), import("node:fs/promises")]);
  const configFileName = resolvePrivateConfigFileName();
  const configPath = path.join(process.cwd(), "config", configFileName);
  try {
    await fs.unlink(configPath);
  } catch (e: any) {
    if (e.code !== "ENOENT") {
      logger.warn(
        `Could not delete ${configFileName} (${e.code}). Attempting to clear it instead.`,
      );
      try {
        await fs.writeFile(configPath, "");
      } catch {
        throw e;
      }
    }
  }

  try {
    await shutdownSystem();
  } catch (shutdownErr) {
    logger.error("Failed to shutdown database system during setup reset:", shutdownErr);
  }

  invalidateSetupCache(true);
  return { success: true, message: "Setup has been reset." };
});

/**
 * Checks which authentication methods are available for a given email address.
 * Used by the sign-in form to dynamically show/hide auth method buttons.
 */
export const checkAuthMethods = query(emailQuerySchema, async (email) => {
  await dbInitPromise;
  if (!auth)
    return {
      success: false,
      hasPassword: true,
      hasPasskey: false,
      hasMagicLink: false,
      hasOAuth: false,
    };
  try {
    const user = await auth.checkUser(
      { email: String(email).trim().toLowerCase() },
      withSystemScope("bootstrap"),
    );
    if (!user) {
      return {
        success: true,
        hasPassword: true,
        hasPasskey: false,
        hasMagicLink: false,
        hasOAuth: false,
      };
    }
    const hasPassword = !!(user as any).password;
    const hasPasskey =
      Array.isArray((user as any).authenticators) && (user as any).authenticators.length > 0;
    const hasMagicLink = !!(user as any).email;
    return {
      success: true,
      hasPassword,
      hasPasskey,
      hasMagicLink,
      hasOAuth: false,
    };
  } catch {
    return {
      success: false,
      hasPassword: true,
      hasPasskey: false,
      hasMagicLink: false,
      hasOAuth: false,
    };
  }
});

export const prefetchFirstCollection = query(async () => {
  try {
    const path = await getCachedFirstCollectionPath("en" as any);
    if (path)
      return {
        success: true,
        collection: { collectionId: "", name: "", path },
      };
    return { success: false, error: "No collections found" };
  } catch {
    return { success: false, error: "Failed to prefetch" };
  }
});

// For backward compatibility (if imports are exported as prefetchFn)
export const prefetch = prefetchFirstCollection;

// ────────────────────────────────────────────────────────────
// Core Business Logic (Internal helpers)
// ────────────────────────────────────────────────────────────

async function signInInternal(event: RequestEvent, input: any) {
  if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    return { success: false, message: "Too many requests." };
  }
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  // A password login that still needs a second factor must not leave the
  // session minted by `authenticate()` alive — it was never delivered to the
  // client and would otherwise be a usable pre-MFA session.
  const discardPreMfaSession = async (sessionId?: string | null, tenantId?: DatabaseId | null) => {
    if (!sessionId) return;
    try {
      await auth.logOut(sessionId as DatabaseId);
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    try {
      invalidateSessionCache(sessionId, tenantId ?? null);
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
  };

  const email = input.email as string;
  const password = (input.security || input.password) as string;
  const isToken = input.isToken === true;

  const result = safeParse(loginFormSchema, { email, password, isToken });
  if (!result.success) {
    const firstIssue = result.issues[0];
    return {
      success: false,
      message: firstIssue?.message || "Please check your details.",
      errors: flatten(result.issues).nested,
    };
  }
  const { email: e, password: p } = result.output;

  let user: any = null;
  let ok = false;

  if (isToken) {
    const tu = await auth.checkUser({ email: e }, withSystemScope("bootstrap"));
    if (!tu) {
      await verifyDummyPassword(p);
      return { success: false, message: "Invalid credentials." };
    }
    if (tu.blocked) {
      return {
        success: false,
        message: "Your account has been suspended. Please contact an administrator.",
      };
    }
    const tr = await auth.consumeToken(p, tu._id, "access");
    if (tr.status) {
      user = tu;
      ok = true;
    } else return { success: false, message: tr.message || "Invalid token." };
  } else {
    const ip = getClientIp(event);
    const ua = event.request.headers.get("user-agent") || "";
    const deviceId =
      (typeof input.deviceId === "string" && input.deviceId.trim()
        ? input.deviceId.trim()
        : undefined) ||
      event.request.headers.get("x-device-id") ||
      undefined;
    let ar: Awaited<ReturnType<typeof auth.authenticate>> = null;
    try {
      ar = await auth.authenticate(e, p, undefined, withSystemScope("bootstrap"), {
        userAgent: ua,
        deviceId,
        ipAddress: ip,
      });
    } catch (authErr) {
      const bodyMsg = (authErr as { body?: { message?: string } } | null)?.body?.message ?? "";
      const msg = authErr instanceof Error ? authErr.message : bodyMsg;
      if (/account is (disabled|blocked)/i.test(msg)) {
        return { success: false, message: "Your account is disabled. Contact an administrator." };
      }
      throw authErr;
    }
    if (ar?.user) {
      user = ar.user;

      // ── Plugin Auth Hooks ──────────────────────────────────────────────
      const authHookResult = await runAfterAuthenticateHooks({
        user,
        method: "password",
        ip,
        userAgent: ua,
        tenantId: (user.tenantId as DatabaseId | null | undefined) ?? null,
      });

      // Plugin can deny the login
      if (authHookResult?.deny) {
        await discardPreMfaSession(
          ar.sessionId,
          (user.tenantId as DatabaseId | null | undefined) ?? null,
        );
        return {
          success: false,
          message: authHookResult.message || AUTH_HOOK_DENIED_MESSAGE,
        };
      }

      // Enrolled TOTP/WebAuthn or any assigned role with mfaRequired mandates the challenge.
      // Policy resolution fails closed (503) — never leave the freshly minted
      // pre-MFA session row alive when that happens.
      let policy: Awaited<ReturnType<typeof resolveLoginMfaPolicy>>;
      try {
        policy = await resolveLoginMfaPolicy(user);
      } catch (policyError) {
        await discardPreMfaSession(
          ar.sessionId,
          (user.tenantId as DatabaseId | null | undefined) ?? null,
        );
        throw policyError;
      }
      const roleMfaRequired = policy.roleMfaRequired;

      // Plugin can force 2FA even if user doesn't have it enabled, or role mandates it
      const requires2FA = policy.requires2FA || authHookResult?.requires2FA === true;

      let usedTrustedDevice = false;
      // 🛡️ TRUSTED-DEVICE OVERRIDE: Deaktivierung des hasTrustedDevice-Skips für Rollen mit mfaRequired: true
      if (requires2FA && !authHookResult?.requires2FA && !roleMfaRequired) {
        const trustedCookie = event.cookies.get("__Host-2fa-trusted-device");
        if (trustedCookie) {
          // 🛡️ HARDENING (pen-test M9): rebind the trusted-device cookie to the
          // CURRENT IP prefix + UA hash. A cookie minted on another device no
          // longer skips 2FA — only the device that completed the original 2FA
          // challenge stays trusted for the 30-day TTL.
          const currentFingerprint = await buildDeviceFingerprint(ip, ua);
          const trustedUserId = await verifyTrustedDeviceToken(trustedCookie, currentFingerprint);
          if (trustedUserId === String(user._id)) {
            logger.debug("Skipping 2FA for trusted device", { userId: user._id });
            usedTrustedDevice = true;
            // Fall through to cookie issuance
          } else {
            await discardPreMfaSession(
              ar.sessionId,
              (user.tenantId as DatabaseId | null | undefined) ?? null,
            );
            return {
              success: false,
              requires2FA: true,
              userId: user._id,
              pending2faToken: signPending2faToken(String(user._id), "pwd"),
              message: "2FA required",
            };
          }
        } else {
          await discardPreMfaSession(
            ar.sessionId,
            (user.tenantId as DatabaseId | null | undefined) ?? null,
          );
          return {
            success: false,
            requires2FA: true,
            userId: user._id,
            pending2faToken: signPending2faToken(String(user._id), "pwd"),
            message: "2FA required",
          };
        }
      } else if (requires2FA) {
        await discardPreMfaSession(
          ar.sessionId,
          (user.tenantId as DatabaseId | null | undefined) ?? null,
        );
        return {
          success: false,
          requires2FA: true,
          userId: user._id,
          pending2faToken: signPending2faToken(String(user._id), "pwd"),
          message: "2FA required",
        };
      }
      ok = true;
      if (usedTrustedDevice && ar.sessionId) {
        await auth.updateSessionAmr(ar.sessionId, ["pwd", "trusted_device"]).catch(() => {});
      }
      const sc = auth.createSessionCookie(ar.sessionId!, isSecureConnection(event));
      try {
        event.cookies.set(sc.name, sc.value, {
          ...(sc.attributes as Record<string, unknown>),
          path: "/",
        });
      } catch (e) {
        logger.error("[auth.remote] Failed to set session cookie:", e);
      }
      bindCsrfToSession(event.cookies, isSecureConnection(event), ar.sessionId!, {
        rebind: true,
      });
      // Prime in-memory session cache so getUserFromSession bypasses sqlite-proxy
      try {
        primeSessionMemoryCache(
          ar.sessionId!,
          user,
          event.locals.tenantId ?? user.tenantId ?? null,
          usedTrustedDevice ? ["pwd", "trusted_device"] : ["pwd"],
        );
        // Also force setup state to COMPLETE so handleAuthentication doesn't short-circuit
        const { invalidateSetupCache } = await import("@src/utils/server/setup-check");
        invalidateSetupCache(false, true);
      } catch (error) {
        logger.debug("[auth.remote] suppressed error", error);
      }
    }
  }

  if (!(ok && user?._id)) return { success: false, message: "Invalid credentials." };

  if (isToken) {
    const authHookResult = await runAfterAuthenticateHooks({
      user,
      method: "token",
      ip: getClientIp(event),
      userAgent: event.request.headers.get("user-agent") || "",
      tenantId: (user.tenantId as DatabaseId | null | undefined) ?? null,
    });
    if (authHookResult?.deny) {
      return {
        success: false,
        message: authHookResult.message || AUTH_HOOK_DENIED_MESSAGE,
      };
    }
    const policy = await resolveLoginMfaPolicy(user);
    if (policy.requires2FA || authHookResult?.requires2FA === true) {
      return {
        success: false,
        requires2FA: true,
        userId: user._id,
        pending2faToken: signPending2faToken(String(user._id), "otp"),
        message: "2FA required",
      };
    }
    const tokenTenantId =
      (user.tenantId as DatabaseId | null | undefined) ??
      (event.locals.tenantId as DatabaseId | null | undefined) ??
      null;
    const s = await auth.createSession({
      user_id: user._id,
      expires: dateToISODateString(
        new Date(Date.now() + sessionTtlMs(getPrivateSettingSync("SESSION_TTL_HOURS"))),
      ),
      tenantId: tokenTenantId,
      userAgent: event.request.headers.get("user-agent") || "",
      ipAddress: getClientIp(event),
      amr: ["otp"],
    });
    const sc = auth.createSessionCookie(s._id, isSecureConnection(event));
    try {
      event.cookies.set(sc.name, sc.value, {
        ...(sc.attributes as Record<string, unknown>),
        path: "/",
      });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    bindCsrfToSession(event.cookies, isSecureConnection(event), s._id, { rebind: true });
    try {
      primeSessionMemoryCache(s._id, user, event.locals.tenantId ?? user.tenantId ?? null, ["otp"]);
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
  }

  auth
    .updateUserAttributes(
      user._id,
      {
        lastAuthMethod: isToken ? "token" : "security",
        lastActiveAt: nowISODateString(),
      },
      withSystemScope("bootstrap"),
    )
    .catch(() => {
      logger.debug("User attribute update after login failed silently");
    });
  auditLogService
    .log(
      "User logged in",
      { id: user._id, email: user.email, ip: getClientIp(event) },
      { type: "user", id: user._id },
      AuditEventType.USER_LOGIN,
      "low",
      { method: isToken ? "token" : "security" },
    )
    .catch(() => {
      logger.debug("Audit log write after login failed silently");
    });

  // Trigger telemetry check in background (non-blocking)
  import("@src/services/observability/telemetry-service")
    .then(({ telemetryService }) => telemetryService.checkUpdateStatus())
    .catch(() => {
      logger.debug("Telemetry background check failed silently");
    });

  // Determine redirect: explicit redirect param takes priority, then first collection, else builder
  // 🛡️ HARDENING: the client-supplied redirect MUST pass safeRedirect() — an
  // attacker could otherwise send the victim off-site after a real login
  // (`/login?redirect=https://evil.example`).
  const { safeRedirect } = await import("@src/utils/security/safe-redirect");
  const landingFor = (firstCollectionPath: string | null) =>
    resolveUserPostAuthLanding(user, {
      roles: event.locals.roles,
      isAdmin: event.locals.isAdmin === true,
      firstCollectionPath,
    });
  let redirectPath = safeRedirect(input.redirect as string, "");
  if (!input.redirect) {
    try {
      const { getCachedFirstCollectionPath } =
        await import("@utils/server/collection-utils.server");
      const userLanguage = (user as any).locale || (user as any).language || "en";
      const userTenantId = (event.locals.tenantId || (user as any).tenantId || null) as
        | string
        | null;
      redirectPath = landingFor(
        await getCachedFirstCollectionPath(userLanguage as any, userTenantId),
      );
    } catch {
      // Fall back to the role-appropriate landing page
    }
  }
  if (!redirectPath) redirectPath = landingFor(null);

  return { success: true, redirectPath };
}

async function signUpInternal(event: RequestEvent, input: any) {
  if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    return { success: false, message: "Too many requests." };
  }
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  const email = input.email as string;
  const username = input.username as string;
  const password = input.password as string;
  const confirm_password = (input.confirm_password as string) || password;
  const token = (input.token as string) || undefined;

  const result = safeParse(signUpFormSchema, {
    email,
    username,
    password,
    confirm_password,
    token,
  });
  if (!result.success) {
    const firstIssue = result.issues[0];
    return {
      success: false,
      message: firstIssue?.message || "Please check your details.",
      errors: flatten(result.issues).nested,
    };
  }
  const { email: e, username: u, password: p, token: t } = result.output;

  const mt = isMultiTenantEnabled();
  const dm = getPrivateSettingSync("DEMO");
  // Open signup follows the DEMO setting alone — a demo instance must not
  // require a registration token.
  const open = !!dm;
  // Demo visitors are isolated by tenant even on an install whose bootstrap
  // config predates the "DEMO implies MULTI_TENANT" invariant.
  const tenantIsolation = mt || open;
  let role = "user",
    invited = false,
    tid: string | undefined;

  if (open && !t) {
    if ((await auth.getUserCount({}, withSystemScope("bootstrap"))) >= 100)
      return { success: false, message: "Demo capacity reached." };
    role = "admin";
    // Reuse the per-visitor demo cookie set by handleDemoTenantAssignment so
    // the sign-up lands in the same seeded workspace (collections/content)
    // the middleware already provisioned. Never collapse demo users into the
    // shared global tree — that would leak their edits to other visitors.
    if (tenantIsolation) {
      const demoCookieName = isSecureConnection(event) ? "__Host-demo_tenant_id" : "demo_tenant_id";
      tid = event.cookies.get(demoCookieName) || generateUUID();
    }
  } else {
    if (!t) return { success: false, message: "Invitation required." };
    const td = await auth.validateRegistrationToken(t);
    if (!(td.isValid && td.details)) return { success: false, message: "Invalid invitation." };
    if (e.toLowerCase() !== td.details.email.toLowerCase())
      return { success: false, message: "Email mismatch." };
    role = td.details.role || "user";
    tid = td.details.tenantId;
    invited = true;
  }

  if (await auth.getUserByEmail({ email: e, tenantId: tid as DatabaseId }))
    return { success: false, message: "Account already exists." };

  const ur = await auth.createUserAndSession(
    {
      email: e,
      username: u,
      password: p,
      role,
      tenantId: tid as DatabaseId,
      isRegistered: true,
      lastAuthMethod: "security",
      lastActiveAt: nowISODateString() as ISODateString,
    },
    {
      expires: new Date(Date.now() + 86400000).toISOString() as ISODateString,
      tenantId: tid as DatabaseId,
    },
  );
  if (!ur.success) return { success: false, message: "Account creation failed." };

  const session = ur.data?.session;
  if (session) {
    const sc = auth.createSessionCookie(session._id, isSecureConnection(event));
    try {
      event.cookies.set(sc.name, sc.value, {
        ...(sc.attributes as Record<string, unknown>),
        path: "/",
      });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    bindCsrfToSession(event.cookies, isSecureConnection(event), session._id, { rebind: true });
  }

  invalidateUserCountCache();
  if (tenantIsolation && !t && tid)
    tenantService.createTenant(u || "My Organisation", ur.data.user._id, tid).catch(() => {
      logger.debug("Tenant creation failed silently during signup");
    });
  if (invited && t)
    auth.consumeRegistrationToken(t).catch(() => {
      logger.debug("Registration token consumption failed silently during signup");
    });

  // The invited user inherits the invite token's role; only builder-capable roles
  // may open /config/collectionbuilder — everyone else lands on the dashboard
  // instead of a 403 page right after the account was created.
  return {
    success: true,
    redirectPath: resolveUserPostAuthLanding(ur.data?.user ?? { role }, {
      roles: event.locals.roles,
      isAdmin: event.locals.isAdmin === true,
    }),
  };
}

/**
 * Handing the password-reset link back to the browser is a LOCAL DEVELOPMENT convenience and must
 * never be the default: the setup wizard makes SMTP optional, so on any such install an anonymous
 * visitor could reset the administrator password and sign in with it (audit 2026-10-31, B1).
 * Opt in explicitly with ALLOW_PASSWORD_RESET_LINK_IN_RESPONSE=true outside production.
 *
 * Read at CALL time, not at module scope: a value captured on import is frozen for the lifetime of
 * the process, and a server bundle built in development can be started as a production process —
 * the flag alone would then be the only thing standing between an anonymous visitor and an
 * administrator password reset. Passing the env object in as an argument also keeps the bundler from
 * inlining `process.env.NODE_ENV` into the server build.
 */
function resetLinkExposureAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLOW_PASSWORD_RESET_LINK_IN_RESPONSE === "true" && env.NODE_ENV !== "production";
}

async function forgotPWInternal(event: RequestEvent, input: any) {
  if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    return { success: false, message: "Too many requests." };
  }
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  const email = input.email as string;
  const result = safeParse(forgotFormSchema, { email });
  if (!result.success) {
    const firstIssue = result.issues[0];
    return {
      success: false,
      message: firstIssue?.message || "Please check your details.",
      errors: flatten(result.issues).nested,
    };
  }

  // Check if SMTP is configured (independent of user existence to prevent timing attacks)
  let smtpConfigured = false;
  try {
    const { dbAdapter } = await loadDbModule();
    const smtpHost = await dbAdapter.system.preferences.get<string>("SMTP_HOST", {
      scope: "system",
    });
    smtpConfigured = !!(smtpHost?.success && smtpHost.data);
  } catch {
    // Ignore errors
  }

  // Without an email provider a reset request is only a no-op message: no token is minted and no
  // link leaves the server, unless a developer opted in locally (see resetLinkExposureAllowed).
  const exposeResetLink = !smtpConfigured && resetLinkExposureAllowed();
  let resetLink: string | undefined;

  try {
    const user = await auth.checkUser({ email: result.output.email });
    if (user?._id && (smtpConfigured || exposeResetLink)) {
      const exp = new Date(Date.now() + 3600000);
      const token = await auth.createToken({
        user_id: user._id,
        expires: exp.toISOString() as ISODateString,
        type: "password_reset",
      });
      auditLogService
        .log(
          "Password reset requested",
          { id: user._id, email: user.email, ip: getClientIp(event) },
          { type: "user", id: user._id },
          AuditEventType.PASSWORD_RESET_REQUESTED,
        )
        .catch(() => {
          logger.debug("Audit log write for password reset request failed silently");
        });
      const origin = new URL(event.request.url).origin;
      const baseUrl = publicEnv.HOST_PROD || origin;
      resetLink = `${baseUrl}/login?token=${token}&email=${encodeURIComponent(result.output.email)}`;

      sendMail({
        recipientEmail: result.output.email,
        subject: "Reset your password",
        templateName: "forgotten-password",
        props: {
          token,
          expiresIn: "1 hour",
          username: user.username,
          resetLink,
        },
        languageTag: "en" as any,
      }).catch(() => {
        logger.warn(`[DEVELOPMENT/NO-SMTP] Password Reset Link for ${user.email}: ${resetLink}`);
      });
    } else {
      // 🛡️ TIMING DEFENSE (CWE-208): prevent email enumeration via response timing
      await verifyDummyPassword("dummy-password");
    }
  } catch (error) {
    logger.debug("[auth.remote] suppressed error", error);
  }

  return {
    success: true,
    message: smtpConfigured
      ? "If an account exists, a reset link has been sent."
      : exposeResetLink
        ? "SMTP not configured — use the link below to reset your password."
        : "Password reset by email is unavailable because no email provider is configured. Ask an administrator to set a new password for you.",
    smtpConfigured,
    // The in-page fallback exists for local development only; in every other case the link never
    // leaves the server (audit 2026-10-31, B1 — account takeover without email access).
    resetLink: exposeResetLink ? resetLink : undefined,
  };
}

async function resetPWInternal(event: RequestEvent, input: any) {
  if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    return { success: false, message: "Too many requests." };
  }
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  const password = input.password as string;
  const confirmPassword = (input.confirmPassword ?? input.confirm_password) as string;
  const token = input.token as string;
  const email = input.email as string;

  const result = safeParse(resetFormSchema, { password, confirmPassword, token, email });
  if (!result.success) {
    const firstIssue = result.issues[0];
    return {
      success: false,
      message: firstIssue?.message || "Please check your details.",
      errors: flatten(result.issues).nested,
    };
  }
  const { password: p, token: t, email: e } = result.output;

  const user = await auth.checkUser({ email: e });
  if (!user?._id) {
    await verifyDummyPassword(p || "dummy-password");
    return { success: false, message: "Invalid reset link.", code: "TOKEN_NOT_FOUND" };
  }

  // 🛡️ Blocked accounts must not be able to rotate their own credential.
  if (user.blocked) {
    return {
      success: false,
      message: "This account is suspended. Contact an administrator.",
      code: "ACCOUNT_BLOCKED",
    };
  }

  // 🛡️ ORDERING: validate BEFORE claiming the token. Consuming first meant a
  // password rejected by the policy (e.g. the stricter PASSWORD_MIN_LENGTH
  // setting) spent a valid one-time link, forcing a fresh reset request.
  try {
    auth.assertPasswordStrength(p);
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : "Password does not meet the security policy.",
      code: "WEAK_PASSWORD",
    };
  }

  const v = await auth.consumeToken(t, user._id, "password_reset");
  if (!v.status) {
    return {
      success: false,
      message: v.message || "Invalid reset link.",
      // Surface TOKEN_EXPIRED / TOKEN_ALREADY_CONSUMED for precise UI toasts
      code: v.code || "TOKEN_INVALID",
    };
  }

  // 🛡️ ORDERING: write the new credential BEFORE revoking sessions. The old
  // order logged the user out even when the password write failed, leaving
  // them with an unchanged password and no session.
  let ur: Awaited<ReturnType<typeof auth.updateUserPassword>>;
  try {
    ur = await auth.updateUserPassword(e, p);
  } catch (err) {
    logger.error("[auth.remote] password reset write failed after token claim", err);
    return {
      success: false,
      message:
        "The reset link was accepted, but the new password could not be saved. Request a new reset link or contact an administrator.",
      code: "PASSWORD_UPDATE_FAILED",
    };
  }
  if (!ur.status) {
    return {
      success: false,
      message:
        "The reset link was accepted, but the new password could not be saved. Request a new reset link or contact an administrator.",
      code: "PASSWORD_UPDATE_FAILED",
    };
  }

  try {
    // The tenant must travel with the revocation: the distributed user marker is
    // stored inside the tenant's cache namespace, and readers resolve
    // `auth:revoke:user:<id>` there. Without it the marker landed in the default
    // namespace and warm sessions on other workers stayed valid.
    await auth.invalidateAllUserSessions(user._id, { tenantId: user.tenantId ?? undefined });
  } catch (err) {
    // The credential is already rotated — surface the failure in logs, but do
    // not report a failed reset that the user would have to repeat.
    logger.error("[auth.remote] failed to revoke sessions after password reset", err);
  }

  // Clear account lockout on password reset so legitimate users who were locked out by brute-force attacks can immediately log in
  try {
    await auth.authInterface?.updateUserAttributes?.(user._id, {
      failedAttempts: 0,
      lockoutUntil: null,
    });
  } catch (err) {
    logger.debug("Failed to clear lockout attributes on password reset", { err });
  }

  auditLogService
    .log(
      "Password reset success",
      { id: user._id, email: user.email, ip: getClientIp(event) },
      { type: "user", id: user._id },
      AuditEventType.PASSWORD_RESET_SUCCESS,
    )
    .catch(() => {
      logger.debug("Audit log write for password reset success failed silently");
    });

  return { success: true, redirectPath: "/login?reset=success" };
}

async function requestMagicLinkInternal(event: RequestEvent, input: any) {
  if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }
    return { success: false, message: "Too many requests." };
  }
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  const email = input.email as string;
  const result = safeParse(forgotFormSchema, { email });
  if (!result.success) {
    const firstIssue = result.issues[0];
    return {
      success: false,
      message: firstIssue?.message || "Please check your details.",
      errors: flatten(result.issues).nested,
    };
  }

  const { sendMagicLinkForEmail } = await import("@src/databases/auth/magic-link");
  const sendResult = await sendMagicLinkForEmail(event, result.output.email);

  return {
    success: true,
    message: "If an account exists, a magic link has been sent.",
    smtpConfigured: sendResult.smtpConfigured,
  };
}

// ────────────────────────────────────────────────────────────
// WebAuthn / Passkeys
// ────────────────────────────────────────────────────────────

export const getPasskeyAuthOptions = command(passkeyEmailSchema, async (data) => {
  const event = getRequestEvent();
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  const email = String(data?.email || "")
    .trim()
    .toLowerCase();
  if (!email) return { success: false, message: "Email is required." };

  const user = await auth.checkUser({ email });
  if (!user?._id || !user.authenticators?.length) {
    return {
      success: false,
      message: "No passkey registered for this account.",
    };
  }

  const {
    generateWebAuthnChallenge,
    buildAuthenticationOptions,
    resolveRpId,
    storeWebAuthnChallenge,
  } = await import("@src/databases/auth/webauthn/webauthn-service");

  // Role-mandated MFA or enrolled 2FA demands UV; ordinary passkey logins use
  // `preferred` so security keys without PIN/biometric are not locked out.
  const policy = await resolveLoginMfaPolicy(user as User);
  const requireUserVerification = policy.requires2FA;

  const challenge = generateWebAuthnChallenge();
  const rpId = resolveRpId(new URL(event.request.url).hostname);

  await storeWebAuthnChallenge(challenge, {
    userId: String(user._id),
    type: "authentication",
    requireUserVerification,
  });

  const options = buildAuthenticationOptions(
    rpId,
    challenge,
    user.authenticators.map((a: any) => ({
      id: a.credentialID,
      type: "public-key" as const,
      transports: a.transports,
    })),
    requireUserVerification,
  );

  return {
    success: true,
    options: {
      ...options,
      challenge: Buffer.from(options.challenge).toString("base64url"),
      allowCredentials: options.allowCredentials?.map((c) => ({
        ...c,
        id: Buffer.from(c.id).toString("base64url"),
      })),
    },
  };
});

export const verifyPasskeyAuth = command(verifyPasskeyAuthSchema, async (data) => {
  const event = getRequestEvent();
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  try {
    const email = String(data?.email || "")
      .trim()
      .toLowerCase();
    const user = await auth.checkUser({ email });
    if (!user?._id) return { success: false, message: "Invalid passkey authentication." };
    if (user.blocked) {
      return {
        success: false,
        message: "Your account has been suspended. Please contact an administrator.",
      };
    }

    const clientData = JSON.parse(
      Buffer.from(data.assertion.response.clientDataJSON, "base64url").toString("utf8"),
    );
    const {
      consumeWebAuthnChallenge,
      verifyAuthenticationResponse,
      findAuthenticatorByCredentialId,
      resolveRpId,
    } = await import("@src/databases/auth/webauthn/webauthn-service");

    const challengePayload = await consumeWebAuthnChallenge(clientData.challenge, "authentication");
    if (!challengePayload || challengePayload.userId !== String(user._id)) {
      return {
        success: false,
        message: "Passkey challenge expired or invalid.",
      };
    }

    const stored = findAuthenticatorByCredentialId(user.authenticators, data.assertion.id);
    if (!stored) return { success: false, message: "Unknown passkey credential." };

    // Re-check the current login policy so a role change between challenge
    // issuance and verification still fails closed to a UV-required assertion.
    const policy = await resolveLoginMfaPolicy(user as User);
    const requireUserVerification =
      challengePayload.requireUserVerification === true || policy.requires2FA;

    const requestUrl = new URL(event.request.url);
    const rpId = resolveRpId(requestUrl.hostname);
    const { verified, newCounter, userVerified } = verifyAuthenticationResponse(
      { ...data.assertion, type: "public-key" as const },
      clientData.challenge,
      rpId,
      stored,
      requestUrl.origin,
      requireUserVerification,
    );

    if (!verified)
      return {
        success: false,
        message: "Passkey signature verification failed.",
      };

    const authHookResult = await runAfterAuthenticateHooks({
      user: user as User,
      method: "passkey",
      ip: getClientIp(event),
      userAgent: event.request.headers.get("user-agent") || "",
      tenantId:
        (user.tenantId as DatabaseId | null | undefined) ??
        (event.locals.tenantId as DatabaseId | null | undefined) ??
        null,
    });
    if (authHookResult?.deny) {
      return {
        success: false,
        message: authHookResult.message || AUTH_HOOK_DENIED_MESSAGE,
      };
    }
    if (authHookResult?.requires2FA) {
      return {
        success: false,
        message:
          "Multi-factor authentication is required. Sign in with a password and TOTP instead.",
      };
    }

    const updatedAuthenticators = (user.authenticators || []).map((a: any) =>
      a.credentialID === stored.credentialID ? { ...a, counter: newCounter } : a,
    );
    await auth.updateUserAttributes(
      user._id as DatabaseId,
      {
        authenticators: updatedAuthenticators,
        lastAuthMethod: "passkey" as any,
      },
      withSystemScope("bootstrap"),
    );

    // AMR truthfulness: only a UV-verified assertion (biometric/PIN) proves an
    // interactive second factor. A presence-only assertion is recorded as
    // `webauthn_up`, which `hasInteractiveMfaAmr` / role-MFA checks reject.
    const uvVerified = userVerified === true;
    const sessionAmr = uvVerified ? ["webauthn"] : ["webauthn_up"];
    const mfaVerifiedAt = uvVerified ? (nowISODateString() as ISODateString) : undefined;
    const session = await auth.createSession({
      user_id: user._id as DatabaseId,
      expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() as ISODateString,
      amr: sessionAmr,
      ...(mfaVerifiedAt ? { mfaVerifiedAt } : {}),
    });
    const sessionCookie = auth.createSessionCookie(
      session._id as DatabaseId,
      isSecureConnection(event),
    );
    event.cookies.set(sessionCookie.name, sessionCookie.value, {
      ...(sessionCookie.attributes as Record<string, unknown>),
      path: "/",
    });
    bindCsrfToSession(event.cookies, isSecureConnection(event), session._id, { rebind: true });
    try {
      primeSessionMemoryCache(
        session._id,
        user,
        event.locals.tenantId ?? user.tenantId ?? null,
        sessionAmr,
        mfaVerifiedAt,
      );
    } catch (error) {
      logger.debug("[auth.remote] suppressed error", error);
    }

    return {
      success: true,
      redirectPath: resolveUserPostAuthLanding(user, {
        roles: event.locals.roles,
        isAdmin: event.locals.isAdmin === true,
      }),
    };
  } catch (err: any) {
    logger.error("Passkey authentication failed:", err.message);
    return { success: false, message: "Passkey authentication failed." };
  }
});
