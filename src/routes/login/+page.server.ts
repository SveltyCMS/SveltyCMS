/**
 * @file src/routes/login/+page.server.ts
 * @description Server-side logic for the login page — load function, OAuth, 2FA, recovery, and form action wrappers.
 *
 * Core auth logic lives in auth.remote.ts as type-safe Remote Functions.
 * The form actions below parse formData and delegate to those functions.
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

const loadAuthConstantsModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/constants"),
);

const loadSsoSessionModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/sso-session"),
);

import {
  generateGithubAuthUrl,
  generateGoogleAuthUrl,
  googleAuth,
} from "@src/databases/auth/google-auth";
import { auth, dbInitPromise } from "@src/databases/db";
import { readSessionCookie } from "@utils/security/session-cookie";
import { resolveRateLimitSecret } from "@utils/security/rate-limit-secret";
import { bindCsrfToSession } from "@utils/security/csrf-utils";
import { resolveUserPostAuthLanding } from "@utils/auth/post-auth-landing.server";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import { signPending2faToken } from "@src/utils/server/pending-2fa-token.server";
import type { User } from "@src/databases/auth/types";
import { isRedirect, type Actions, fail, redirect } from "@sveltejs/kit";
import { RateLimiter } from "@src/hooks/handle-rate-limit";
import type { PageServerLoad } from "./$types";
import type { ISODateString, DatabaseId } from "@src/content/types";
import {
  getPrivateSettingSync,
  getPublicSetting,
  getUntypedSetting,
} from "@src/services/core/settings-service";
import { adminThemeService } from "@src/services/core/admin-theme-service";
import { resolveLoginBranding, type LoginBranding } from "@utils/theme-merge";
import { publicEnv } from "@src/stores/global-settings.svelte";
import { logger } from "@utils/logger";
import { sendMail } from "@utils/email.server";
import { safeRedirect } from "@src/utils/security/safe-redirect";

import { getSystemState } from "@src/stores/system/state.svelte.ts";
import pkg from "@root/package.json";

// Auth actions delegate to auth.remote.ts
import {
  signIn as signInFn,
  signUp as signUpFn,
  forgotPW as forgotPWFn,
  resetPW as resetPWFn,
  prefetch as prefetchFn,
} from "./auth.remote";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AUTH_SERVICE_TIMEOUT_MS = 10_000;
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000;
const DB_HEALTH_CACHE_TTL_MS = 30_000;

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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getUserLanguage(): string {
  try {
    const langFromStore = (globalThis as any).__app?.systemLanguage;
    if (langFromStore) return langFromStore;
  } catch (error) {
    logger.debug("[+page.server] suppressed error", error);
  }
  return "en";
}

let _dbHealthCache: {
  healthy: boolean;
  reason?: string;
  timestamp: number;
} | null = null;

async function checkDatabaseHealth(): Promise<{
  healthy: boolean;
  reason?: string;
}> {
  const now = Date.now();
  // Only cache positive results. Negative results are retried to avoid
  // showing the error modal when the boot engine hasn't reported in yet.
  if (_dbHealthCache?.healthy && now - _dbHealthCache.timestamp < DB_HEALTH_CACHE_TTL_MS) {
    return { healthy: true };
  }

  try {
    if (auth && typeof auth.getUserCount === "function") {
      await auth.getUserCount({}, withSystemScope("bootstrap"));
      // Users exist or DB is empty — neither is an error.
      // An empty database is the normal state for first-user signup.
      _dbHealthCache = { healthy: true, timestamp: now };
      return { healthy: true };
    }
    // Auth not ready yet — skip health check, let sign-in form handle it
    _dbHealthCache = { healthy: true, timestamp: now };
    return { healthy: true };
  } catch (err: any) {
    _dbHealthCache = {
      healthy: false,
      reason: err.message,
      timestamp: now,
    };
    return {
      healthy: false,
      reason: err.message,
    };
  }
}

/**
 * Authoritative first-admin check: a fresh DB query that bypasses the stale
 * `locals.isFirstUser` cache. Never throws — a failed role-filter count falls
 * back to the DB health probe.
 */
async function resolveHasAdminUser(): Promise<boolean> {
  if (!auth || typeof auth.getUserCount !== "function") return false;
  try {
    const adminCount = await auth.getUserCount({ role: "admin" }, withSystemScope("bootstrap"));
    return adminCount > 0;
  } catch {
    // Fall back to DB health check if role filter fails
    return (await checkDatabaseHealth()).healthy;
  }
}

async function waitForAuthService(): Promise<boolean> {
  const startTime = Date.now();
  while (Date.now() - startTime < AUTH_SERVICE_TIMEOUT_MS) {
    if (auth && typeof auth.getUserCount === "function") return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return !!(auth && typeof auth.getUserCount === "function");
}

async function shouldShowGoogleOAuth(_hasInvite?: boolean): Promise<boolean> {
  if (!getPrivateSettingSync("GOOGLE_CLIENT_ID")) return false;
  return true;
}

async function loadLoginBranding(tenantId?: string | null) {
  try {
    const [tenantSiteName, logoUrl, accentColor, adminTheme] = await Promise.all([
      getPublicSetting("SITE_NAME", tenantId ?? undefined),
      getUntypedSetting<string>("LOGO_URL", "public", tenantId ?? undefined).catch(() => null),
      getUntypedSetting<string>("ACCENT_COLOR", "public", tenantId ?? undefined).catch(() => null),
      adminThemeService.getAdminTheme(tenantId),
    ]);
    return resolveLoginBranding(
      adminTheme,
      (tenantSiteName as string) || publicEnv.SITE_NAME || "SveltyCMS",
      { logoUrl, accentColor },
    );
  } catch {
    return resolveLoginBranding(null, publicEnv.SITE_NAME || "SveltyCMS");
  }
}

async function shouldShowGithubOAuth(_hasInvite?: boolean): Promise<boolean> {
  if (!getPrivateSettingSync("GITHUB_CLIENT_ID")) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

export const load: PageServerLoad = async ({
  url,
  cookies,
  fetch,
  request,
  locals,
  getClientAddress,
}) => {
  const userLanguage = getUserLanguage();

  // Start branding now: it only reads settings/theme and never rejects, so it
  // overlaps the DB-init gate below instead of serialising ahead of it.
  const brandingPromise = loadLoginBranding(locals?.tenantId);

  // Default values — updated after DB init once settings cache is loaded
  let demoMode = false;
  let isOpenSignup = false;

  // Snapshotted before the DB read below — error branches must keep these
  // construction-time values (the main return re-reads demoMode/isOpenSignup).
  const errorDefaultsBase = {
    hasAdminUser: true,
    showGoogleOAuth: false,
    showGithubOAuth: false,
    showPasskey: false,
    showMagicLink: false,
    hasExistingOAuthUsers: false,
    ssoProviders: [] as import("@src/databases/auth/sso-session").PublicSsoProvider[],
    isOpenSignup,
    loginForm: {},
    forgotForm: {},
    resetForm: {},
    signUpForm: {},
    demoMode,
    redirectTo: "",
    twoFAChallenge: null as { userId: string; pending2faToken: string } | null,
  };

  const errorDefaults = (loginBranding: LoginBranding) => ({
    ...errorDefaultsBase,
    loginBranding,
  });

  try {
    const systemState = getSystemState();

    if (systemState.overallState === "FAILED") {
      const lastFailure = systemState.performanceMetrics.stateTransitions
        .slice()
        .reverse()
        .find((t: any) => t.to === "FAILED");
      return {
        ...errorDefaults(await brandingPromise),
        showDatabaseError: true,
        authNotReady: true,
        errorReason: lastFailure?.reason || "System initialisation failed.",
        authNotReadyMessage: lastFailure?.reason || "System initialisation failed.",
        canReset: true,
      };
    }

    // Branding and DB init are independent — await both in a single hop.
    const [defaultBranding] = await Promise.all([brandingPromise, dbInitPromise]);

    // Re-read multi-tenancy and demo mode from settings cache (now guaranteed loaded)
    demoMode = !!getPrivateSettingSync("DEMO");
    // Open signup follows the DEMO setting alone — a demo instance (even a
    // single-tenant one) must not require a registration token.
    isOpenSignup = demoMode;

    const dbHealth = await checkDatabaseHealth();
    if (!dbHealth.healthy) {
      return {
        ...errorDefaults(defaultBranding),
        showDatabaseError: true,
        authNotReady: true,
        errorReason: dbHealth.reason,
        authNotReadyMessage: dbHealth.reason,
        canReset: true,
      };
    }

    const authReady = await waitForAuthService();
    if (!(authReady && auth)) {
      const { isSetupCompleteAsync } = await import("@utils/server/setup-check");
      const setupComplete = await isSetupCompleteAsync();
      if (!setupComplete) {
        return {
          ...errorDefaults(defaultBranding),
          authNotReady: true,
          authNotReadyMessage: "Database is empty. Please run setup.",
        };
      }
      return {
        ...errorDefaults(defaultBranding),
        authNotReady: true,
        authNotReadyMessage: "System is still initialising.",
      };
    }

    if (!locals) locals = {} as App.Locals;

    // If already authenticated, redirect to the intended destination or default
    if (locals.user) {
      // Same landing rule as the login commands: a role without the
      // collection-builder permission would get a 403 from the builder page.
      const returnTo = safeRedirect(
        url.searchParams.get("redirect"),
        resolveUserPostAuthLanding(locals.user, {
          roles: locals.roles,
          isAdmin: locals.isAdmin === true,
        }),
      );
      throw redirect(302, returnTo);
    }

    // Magic Link Verification
    const magicToken = url.searchParams.get("magic_token");
    const magicEmail = url.searchParams.get("email");
    if (magicToken && magicEmail) {
      const { verifyMagicLink } = await import("@src/databases/auth/magic-link");
      const result = await verifyMagicLink({
        token: magicToken,
        email: magicEmail,
        cookies,
        request,
        isSecure: (await loadAuthConstantsModule()).isSecureCookieContext(
          url.protocol,
          url.hostname,
        ),
        getClientAddress,
        userLanguage: userLanguage || "en",
      });
      if (result.success) {
        throw redirect(303, result.redirectPath);
      }
      if (result.requires2FA) {
        return {
          ...errorDefaults(defaultBranding),
          twoFAChallenge: {
            userId: result.userId,
            pending2faToken: result.pending2faToken,
          },
        };
      }
      return {
        ...errorDefaults(defaultBranding),
        error: result.message || "Invalid or expired magic link.",
      };
    }

    // Invite flow
    const inviteToken = url.searchParams.get("invite_token");
    if (inviteToken) {
      const tokenData = await auth.validateRegistrationToken(inviteToken);
      // Both provider flags are settings reads independent of the token result.
      const [showGoogleOAuth, showGithubOAuth] = await Promise.all([
        shouldShowGoogleOAuth(true),
        shouldShowGithubOAuth(true),
      ]);
      if (tokenData.isValid && tokenData.details) {
        return {
          ...errorDefaults(defaultBranding),
          hasAdminUser: locals.isFirstUser === false,
          showGoogleOAuth,
          showGithubOAuth,
          isInviteFlow: true,
          token: inviteToken,
          invitedEmail: tokenData.details.email,
          roleId: tokenData.details.role,
        };
      }
      return {
        ...errorDefaults(defaultBranding),
        hasAdminUser: locals.isFirstUser === false,
        showGoogleOAuth,
        showGithubOAuth,
        inviteError: "This invitation token appears to be invalid, expired, or already used.",
        signUpForm: { token: inviteToken },
      };
    }

    // Google OAuth callback
    const code = url.searchParams.get("code");
    if (publicEnv.USE_GOOGLE_OAUTH && code) {
      try {
        const googleAuthInstance = await googleAuth();
        if (!googleAuthInstance) throw new Error("Google OAuth client is not initialised");
        const { tokens } = await googleAuthInstance.getToken(code);
        if (!tokens) throw new Error("Failed to retrieve Google OAuth tokens.");
        googleAuthInstance.setCredentials(tokens);

        const userInfoResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        if (!userInfoResponse.ok) throw new Error("Failed to retrieve Google user information.");
        const googleUser = await userInfoResponse.json();

        const { verifyOAuthState } = await import("@src/databases/auth/google-auth");
        const stateParam = url.searchParams.get("state");
        const oauthInviteToken = verifyOAuthState(stateParam);
        if (stateParam && !oauthInviteToken)
          throw new Error("Invalid or tampered OAuth state parameter.");
        if (!auth) throw new Error("Auth service is not initialised");

        const email = googleUser.email;
        if (!email) throw new Error("Google did not return an email address.");
        const existingUser = await auth.checkUser({ email });

        if (!existingUser && oauthInviteToken) {
          const tokenData: any = await auth.validateRegistrationToken(oauthInviteToken);
          if (
            tokenData.isValid &&
            tokenData.details &&
            tokenData.details.email.toLowerCase() === email.toLowerCase()
          ) {
            const newUser = await auth.createUser({
              email,
              username: googleUser.name || email.split("@")[0],
              role: tokenData.details.role || "user",
              permissions: [],
              isRegistered: true,
              lastAuthMethod: "google",
            });
            await auth.consumeRegistrationToken(oauthInviteToken);

            const hostLink = publicEnv.HOST_PROD || `https://${request.headers.get("host")}`;
            const sitename = publicEnv.SITE_NAME || "SveltyCMS";
            sendMail({
              recipientEmail: email,
              subject: `Welcome to ${sitename}`,
              templateName: "welcomeUser",
              props: {
                username: googleUser.name || newUser?.username || "",
                email,
                hostLink,
                sitename,
              },
              languageTag: userLanguage,
            }).catch(() => {
              logger.debug("Welcome email sending failed silently");
            });
          }
        }

        if (existingUser) {
          if (existingUser.blocked) {
            return {
              success: false,
              message: "Your account has been suspended. Please contact an administrator.",
            };
          }
          const mfaPolicy = await resolveLoginMfaPolicy(existingUser as User);
          if (mfaPolicy.requires2FA) {
            return {
              ...errorDefaults(defaultBranding),
              twoFAChallenge: {
                userId: String(existingUser._id),
                pending2faToken: signPending2faToken(String(existingUser._id)),
              },
            };
          }
          const session = await auth.createSession({
            user_id: existingUser._id as DatabaseId,
            expires: new Date(Date.now() + SESSION_DURATION_MS).toISOString() as ISODateString,
            amr: ["oauth"],
          });
          const isSecure = (await loadAuthConstantsModule()).isSecureCookieContext(
            url.protocol,
            url.hostname,
          );
          const sessionCookie = auth.createSessionCookie(session._id as DatabaseId, isSecure);
          cookies.set(sessionCookie.name, sessionCookie.value, {
            ...(sessionCookie.attributes as Record<string, unknown>),
            path: "/",
          });
          bindCsrfToSession(cookies, isSecure, session._id, { rebind: true });

          auth
            .updateUserAttributes(
              existingUser._id as any,
              {
                lastAuthMethod: "google",
                lastActiveAt: nowISODateString() as any,
              },
              withSystemScope("bootstrap"),
            )
            .catch(() => {
              logger.debug("Google user attribute update failed silently");
            });

          throw redirect(
            303,
            resolveUserPostAuthLanding(existingUser, {
              roles: locals.roles,
              isAdmin: locals.isAdmin === true,
            }),
          );
        }
      } catch (err: any) {
        if (isRedirect(err)) throw err;
        logger.error("OAuth error:", err.message);
        const [showGoogleOAuth, showGithubOAuth] = await Promise.all([
          shouldShowGoogleOAuth(),
          shouldShowGithubOAuth(),
        ]);
        return {
          ...errorDefaults(defaultBranding),
          showGoogleOAuth,
          showGithubOAuth,
          oauthError: "OAuth authentication failed. Please try again.",
        };
      }
    }

    // Run all 10 independent login page config/branding/SSO/admin lookups concurrently.
    const [
      showGoogleOAuth,
      showGithubOAuth,
      webauthnRpId,
      passkeyEnabled,
      smtpHost,
      magicLinkEnabled,
      loginBranding,
      ssoProviders,
      hasAdminUser,
      authConstants,
    ] = await Promise.all([
      shouldShowGoogleOAuth(),
      shouldShowGithubOAuth(),
      getUntypedSetting("WEBAUTHN_RP_ID", "private"),
      getUntypedSetting("PASSKEY_ENABLED", "private"),
      getUntypedSetting("SMTP_HOST", "private"),
      getUntypedSetting("MAGIC_LINK_ENABLED", "private"),
      loadLoginBranding(locals.tenantId),
      loadSsoSessionModule().then(
        async ({ loadSsoProvidersFromSettings, getPublicSsoProviders }) => {
          await loadSsoProvidersFromSettings(locals.tenantId as string);
          return getPublicSsoProviders(locals.tenantId as string);
        },
      ),
      // Resolved hasAdminUser only feeds this return value — no branch needs it earlier.
      resolveHasAdminUser(),
      loadAuthConstantsModule(),
    ]);
    const showPasskey = !!(webauthnRpId || passkeyEnabled);
    const showMagicLink = !!(smtpHost || magicLinkEnabled);
    const pkgVersion = pkg.version;

    return {
      ...errorDefaults(defaultBranding),
      demoMode,
      isOpenSignup,
      hasAdminUser,
      showGoogleOAuth,
      showGithubOAuth,
      showPasskey,
      showMagicLink,
      hasExistingOAuthUsers: false,
      ssoProviders,
      firstCollectionPath: "/config/collectionbuilder",
      pkgVersion,
      loginBranding,
      redirectTo: safeRedirect(url.searchParams.get("redirect"), ""),
      // Returning user: handle-authentication sets locals.returningUser when a session cookie was
      // present but invalid/expired (then deletes the dead cookie). Fall back to raw cookie presence
      // for any path that bypasses that branch. A valid session is already redirected away by hooks,
      // so this only flags lapsed sessions → default to the Sign In form (no extra cookie needed).
      returningUser: Boolean(
        locals.returningUser ??
        readSessionCookie(cookies, authConstants.isSecureCookieContext(url.protocol, url.hostname)),
      ),
    };
  } catch (err: any) {
    if (isRedirect(err)) throw err;
    logger.error("Load error:", err.message);
    return {
      ...errorDefaults(await brandingPromise),
      error: err.message,
    };
  }
};

// ---------------------------------------------------------------------------
// Actions (OAuth, 2FA, Recovery — auth actions in auth.server.ts)
// ---------------------------------------------------------------------------

async function formDataToRecord(request: Request): Promise<Record<string, unknown>> {
  const formData = await request.formData();
  const data: Record<string, unknown> = {};
  formData.forEach((v, k) => {
    data[k] = v;
  });
  return data;
}

async function runAuthFormAction<
  T extends { success?: boolean; redirectPath?: string; message?: string },
>(
  request: Request,
  fn: (data: Record<string, unknown>) => Promise<T>,
  failStatus: 400 | 401,
  fallbackMessage: string,
) {
  const data = await formDataToRecord(request);
  const result = await fn(data);
  if (result?.success && result?.redirectPath) {
    throw redirect(303, result.redirectPath);
  }
  if (!result?.success) {
    return fail(failStatus, result ?? { success: false, message: fallbackMessage });
  }
  return result;
}

export const actions: Actions = {
  signIn: async ({ request }) => {
    const result = await runAuthFormAction(request, signInFn, 401, "Sign in failed");
    logger.info(`[SignInAction] result: ${JSON.stringify(result)}`);
    return result;
  },
  signUp: async ({ request }) => runAuthFormAction(request, signUpFn, 400, "Sign up failed"),
  forgotPW: async ({ request }) =>
    runAuthFormAction(request, forgotPWFn, 400, "Failed to process request"),
  resetPW: async ({ request }) =>
    runAuthFormAction(request, resetPWFn, 400, "Failed to reset password"),
  prefetch: async () => prefetchFn(),

  signInOAuth: async (event) => {
    if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
      event.setHeaders({ "Retry-After": "60" });
      return fail(429, { message: "Too many requests." });
    }
    const inviteToken = event.url.searchParams.get("invite_token");
    const authUrl = await generateGoogleAuthUrl(inviteToken, undefined);
    throw redirect(303, authUrl, { external: true });
  },

  signInOAuthGithub: async (event) => {
    if (process.env.TEST_MODE !== "true" && (await limiter.isLimited(event))) {
      event.setHeaders({ "Retry-After": "60" });
      return fail(429, { message: "Too many requests." });
    }
    const inviteToken = event.url.searchParams.get("invite_token");
    const authUrl = await generateGithubAuthUrl(inviteToken, undefined);
    throw redirect(303, authUrl, { external: true });
  },
};
