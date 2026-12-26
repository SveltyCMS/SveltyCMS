/**
 * @file src/routes/login/oauth/+page.server.ts
 * @description Server-side logic for the OAuth page.
 */

// Utils
import { contentSystem } from "@src/content/index.server";
import { generateUUID, timingSafeStringEqual } from "@utils/native-utils";
import { getTestSecret } from "@utils/server/setup-check";
import type { DatabaseId, ISODateString } from "@src/content/types";

const loadEgressGuardModule = /* @__PURE__ */ lazyModule(() => import("@src/utils/egress-guard"));

// System Logger
import {
  generateGithubAuthUrl,
  generateGoogleAuthUrl,
  getOAuthRedirectUri,
  verifyOAuthState,
} from "@src/databases/auth/google-auth";
//Db
import { auth, dbInitPromise } from "@src/databases/db";
// Cache invalidation
import { invalidateUserCountCache } from "@src/databases/auth/authorization-cache";
import type { Locale } from "@src/paraglide/runtime";
// Stores
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { publicEnv } from "@src/stores/global-settings.svelte";
import { type Cookies, error, isHttpError, isRedirect, redirect } from "@sveltejs/kit";
import { logger } from "@utils/logger";
import { bindCsrfToSession } from "@utils/security/csrf-utils";
import { safeRedirect } from "@utils/security/safe-redirect";
import { saveAvatarImage } from "@utils/media/media-storage.server";
// Auth
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";
import type { Actions, PageServerLoad } from "./$types";
import { lazyModule } from "@utils/lazy-module";

const loadGoogleAuthLibrary = /* @__PURE__ */ lazyModule(() => import("google-auth-library"));
const loadAuditServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/security/audit-service"),
);

// Types
interface GoogleUserInfo {
  email?: string | null;
  verified_email?: boolean | null;
  family_name?: string | null;
  given_name?: string | null;
  locale?: string | null;
  name?: string | null;
  picture?: string | null;
}

// Send welcome email
async function sendWelcomeEmail(
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  email: string,
  username: string,
  request: Request,
  userLanguage = "en",
) {
  try {
    const hostProd = publicEnv.HOST_PROD;
    const siteName = publicEnv.SITE_NAME;
    const emailProps = {
      username,
      email,
      hostLink: hostProd || `https://${request.headers.get("host")}`,
      sitename: siteName || "SveltyCMS",
    };

    const internalKey = getPrivateSettingSync("JWT_SECRET_KEY");

    await fetchFn("/api/send-mail", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-key": internalKey || "",
      },
      body: JSON.stringify({
        recipientEmail: email,
        subject: `Welcome to ${emailProps.sitename}`,
        templateName: "welcomeUser",
        props: emailProps,
        languageTag: userLanguage,
      }),
    });
    logger.debug("Welcome email sent", { email });
  } catch (err) {
    logger.error("Error sending welcome email:", err as Error);
  }
}

// Helper function to fetch and save Google avatar
async function fetchAndSaveGoogleAvatar(
  avatarUrl: string,
  userEmail: string,
): Promise<string | null> {
  try {
    logger.debug(`Fetching Google avatar from: ${avatarUrl}`);

    // Ensure database is fully initialized before saving avatar
    await dbInitPromise;

    // 🛡️ SSRF defense-in-depth: avatarUrl originates from the IdP userinfo
    // response — still routed through the awaited egress guard + safeFetch
    // (blocks private IPs, redirect re-validation, size cap).
    const { validateEgressUrl, safeFetch } = await loadEgressGuardModule();
    await validateEgressUrl(avatarUrl, {
      allowHttp: process.env.NODE_ENV === "development",
    });
    const result = await safeFetch(avatarUrl, {
      allowHttp: process.env.NODE_ENV === "development",
      timeoutMs: 15_000,
      maxSizeBytes: 5 * 1024 * 1024,
    });
    if (!result.success || !result.bodyBytes) {
      throw new Error(`Failed to fetch avatar: ${result.error || result.status}`);
    }
    const blob = new Blob([new Uint8Array(result.bodyBytes)]);

    // Determine the correct file type from the response
    const contentType = result.headers?.["content-type"] || "image/jpeg";
    let fileName = "google-avatar.jpg";
    let mimeType = "image/jpeg";

    if (contentType.includes("image/png")) {
      fileName = "google-avatar.png";
      mimeType = "image/png";
    } else if (contentType.includes("image/webp")) {
      fileName = "google-avatar.webp";
      mimeType = "image/webp";
    } else if (contentType.includes("image/gif")) {
      fileName = "google-avatar.gif";
      mimeType = "image/gif";
    }

    const avatarFile = new File([blob], fileName, { type: mimeType });

    logger.debug(
      `Created avatar file: ${fileName}, size: ${avatarFile.size} bytes, type: ${mimeType}`,
    );

    const savedUrl = await saveAvatarImage(avatarFile, userEmail);

    if (!savedUrl) {
      throw new Error("Failed to save avatar image");
    }

    logger.debug(`Avatar saved successfully at: ${savedUrl}`);
    return savedUrl;
  } catch (err) {
    logger.error("Error fetching and saving Google avatar:", {
      error: err instanceof Error ? err.message : "Unknown error",
      stack: err instanceof Error ? err.stack : undefined,
      avatarUrl,
    });
    return null;
  }
}

// Handle Google OAuth user data
async function handleGoogleUser(
  googleUser: GoogleUserInfo,
  isFirst: boolean,
  token: string | null,
  refreshToken: string | null,
  cookies: Cookies,
  fetchFn: typeof fetch,
  request: Request,
  url: URL,
  isTestOAuthMock = false,
  clientIp = "",
  requestTenantId: DatabaseId | null = null,
): Promise<void> {
  const email = googleUser.email;
  if (!email) {
    throw new Error("Google did not return an email address");
  }
  if (googleUser.verified_email !== true) {
    throw error(403, "OAuth account email address is not verified.");
  }

  const { isSetupCompleteAsync } = await import("@utils/server/setup-check");
  const setupComplete = await isSetupCompleteAsync();

  let resolvedUserLanguage = "en";
  if (googleUser.locale) {
    const supportedLocales = (publicEnv.LOCALES || [publicEnv.BASE_LOCALE || "en"]) as Locale[];
    const locale = googleUser.locale as Locale;
    if (supportedLocales.includes(locale)) {
      resolvedUserLanguage = locale;
    }
  }

  if (!auth) {
    logger.error("Auth adatper not initialized cannot login using oauth");
  }

  // Check if user exists (scoped to request tenant when available)
  let user = await auth?.checkUser(
    requestTenantId ? { email, tenantId: requestTenantId } : { email },
  );

  logger.debug("OAuth user lookup for email", { email });
  logger.debug(`User found: ${user ? "YES" : "NO"}`);
  if (user) {
    logger.debug(`Existing user ID: ${user._id}, username: ${user.username}`);
  }

  if (user) {
    // Existing user - no token required for sign-in
    logger.debug(
      `Existing user signing in: ${user._id}, current avatar: ${user.avatar ? "YES" : "NO"}`,
    );

    // Always try to update avatar from Google if available and user doesn't have one
    let avatarUrl: string | null = null;
    if (
      !isTestOAuthMock &&
      googleUser.picture &&
      (!user.avatar || user.avatar === null || user.avatar === undefined)
    ) {
      avatarUrl = await fetchAndSaveGoogleAvatar(googleUser.picture, email);
    }

    // Always update user attributes (even if avatar is null, to ensure other fields are updated)
    const updateData: Record<string, unknown> = {
      email,
      lastAuthMethod: "google",
      firstName: googleUser.given_name ?? user.firstName ?? "",
      lastName: googleUser.family_name ?? user.lastName ?? "",
    };

    if (avatarUrl) {
      updateData.avatar = avatarUrl;
    }

    //Store refresh token for existing user if we receive a new one.
    if (refreshToken) {
      updateData.googleRefreshToken = refreshToken;
    }

    logger.debug("Updating user attributes:", updateData);
    if (!auth) {
      throw new Error("Auth system not initialized");
    }
    await auth.updateUserAttributes(user._id as DatabaseId, updateData);
    logger.debug(`Updated user attributes for: ${user._id}`);
  } else {
    // Handle new user creation with invite token validation
    if (isFirst && (!setupComplete || isTestOAuthMock)) {
      // Handle first user (admin) creation - no token required
      let avatarUrl: string | null = null;
      if (!isTestOAuthMock && googleUser.picture) {
        avatarUrl = await fetchAndSaveGoogleAvatar(googleUser.picture, email);
      }
      // Create the first user (admin)

      // Get admin role from roles list
      const roles = await auth?.getAllRoles();
      const adminRole = roles?.find((r: any) => r.isAdmin);
      if (!adminRole) {
        throw new Error("Admin role not found in roles configuration");
      }

      const userData = {
        email,
        username: googleUser.name ?? "",
        firstName: googleUser.given_name ?? undefined,
        lastName: googleUser.family_name ?? undefined,
        avatar: avatarUrl ?? undefined,
        role: adminRole._id,
        lastAuthMethod: "google",
        isRegistered: true,
        blocked: false,
        googleRefreshToken: refreshToken ?? undefined,
      };

      logger.debug("Creating first user (admin) with data:", {
        ...userData,
        email: userData.email.replace(/(.{2}).*@(.*)/, "$1****@$2"),
      });
      user = await auth?.createUser(userData, true); // Invalidate user count cache after first user (admin) creation
      invalidateUserCountCache();

      // Send welcome email for new admin
      await sendWelcomeEmail(fetchFn, email, googleUser.name || "", request, resolvedUserLanguage);
    } else {
      const { isMultiTenantEnabled } = await import("@utils/tenant-isolation.server");
      const isOpenSignup = isMultiTenantEnabled() && Boolean(getPrivateSettingSync("DEMO"));

      // For non-first users, validate the invite token (unless open signup demo mode is active)
      if (!token && !isOpenSignup) {
        throw new Error("A valid invitation is required to create an account via OAuth");
      }
      // TEST_MODE: skip real token validation for E2E test mocks
      let inviteRole: any = undefined;
      let tenantId: DatabaseId | undefined = undefined;

      if (isOpenSignup && !token) {
        const roles = await auth?.getAllRoles();
        const adminRole = roles?.find((r: any) => r.isAdmin);
        inviteRole = adminRole?._id || "admin";
        const demoCookieName = isSecureCookieContext(url.protocol, url.hostname)
          ? "__Host-demo_tenant_id"
          : "demo_tenant_id";
        tenantId = (cookies.get(demoCookieName) || generateUUID()) as DatabaseId;
      } else if (isTestOAuthMock) {
        inviteRole = url.searchParams.get("__test_role__") || "admin";
      } else {
        const tokenValidation = await auth?.validateRegistrationToken(token!);
        if (!(tokenValidation?.isValid && tokenValidation?.details)) {
          throw new Error("This invitation is invalid, expired, or has already been used");
        }
        // Check that the OAuth email matches the invited email
        if (email.toLowerCase() !== tokenValidation.details.email.toLowerCase()) {
          throw new Error("The Google account email does not match the invitation email");
        }
        // Use the role from the token for invited users
        inviteRole = tokenValidation.details.role;
        tenantId = tokenValidation.details.tenantId as DatabaseId;
      }
      let avatarUrl: string | null = null;
      if (!isTestOAuthMock && googleUser.picture) {
        avatarUrl = await fetchAndSaveGoogleAvatar(googleUser.picture, email);
      }

      // Create the invited user with the role from the token
      const userData = {
        email,
        username: googleUser.name ?? "",
        firstName: googleUser.given_name ?? undefined,
        lastName: googleUser.family_name ?? undefined,
        avatar: avatarUrl ?? undefined,
        role: inviteRole,
        tenantId,
        lastAuthMethod: "google",
        isRegistered: true,
        blocked: false,
        googleRefreshToken: refreshToken ?? undefined,
      };

      logger.debug("Creating invited user with data:", {
        ...userData,
        email: userData.email.replace(/(.{2}).*@(.*)/, "$1****@$2"),
      });
      user = await auth?.createUser(userData, true);
      // Invalidate user count cache after user creation
      invalidateUserCountCache();

      // Consume the invite token after successful user creation
      if (token) {
        await auth?.consumeRegistrationToken(token);
      }
      if (isOpenSignup && isMultiTenantEnabled() && tenantId && user?._id) {
        const { tenantService } = await import("@src/services/core/tenant-service");
        tenantService
          .createTenant(googleUser.name || "My Organisation", user._id, tenantId)
          .catch(() => {
            logger.debug("Tenant creation failed silently during OAuth signup");
          });
      }
      logger.info(
        `Invited user ${user?.username} created successfully via OAuth and token consumed`,
      );

      // Send welcome email for invited users
      await sendWelcomeEmail(fetchFn, email, googleUser.name || "", request, resolvedUserLanguage);
    }
  }

  if (!user?._id) {
    throw new Error("User ID is missing after creation or retrieval");
  }
  if (user.blocked) {
    throw error(403, "Your account has been suspended. Please contact an administrator.");
  }
  const authHookResult = await runAfterAuthenticateHooks({
    user,
    method: "oauth",
    ip: clientIp,
    userAgent: request.headers.get("user-agent") || "",
    tenantId: (user.tenantId as DatabaseId | null | undefined) ?? null,
  });
  if (authHookResult?.deny) {
    throw error(403, authHookResult.message || AUTH_HOOK_DENIED_MESSAGE);
  }
  if (authHookResult?.requires2FA) {
    throw error(
      403,
      "Multi-factor authentication is required. Sign in with a password and TOTP instead.",
    );
  }
  // Role-mandated MFA (or an enrolled second factor) cannot be satisfied by an
  // OAuth identity assertion — fail closed before creating a session or cookie.
  const mfaPolicy = await resolveLoginMfaPolicy(user);
  if (mfaPolicy.requires2FA) {
    throw error(
      403,
      "Multi-factor authentication is required for your role. Sign in with a password and TOTP instead.",
    );
  }
  // Create User Session and set cookie
  if (!auth) {
    throw new Error("Auth system not initialized");
  }
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
  const sessionTenantId =
    (user.tenantId as DatabaseId | null | undefined) ?? requestTenantId ?? undefined;
  const session = await auth.createSession({
    user_id: user._id,
    ...(sessionTenantId ? { tenantId: sessionTenantId } : {}),
    expires: expiresAt.toISOString() as ISODateString,
    amr: ["oauth"],
  });
  const isSecure =
    url.protocol === "https:" ||
    (url.hostname !== "localhost" &&
      process.env.NODE_ENV !== "development" &&
      process.env.TEST_MODE !== "true");
  const sessionCookie = auth.createSessionCookie(session._id, isSecure);
  const cookieAttributes = sessionCookie.attributes as Record<string, unknown>;
  cookies.set(sessionCookie.name, sessionCookie.value, {
    ...cookieAttributes,
    path: "/",
  });
  bindCsrfToSession(cookies, isSecure, session._id, { rebind: true });

  try {
    const { auditService, AuditEventType } = await loadAuditServiceModule();
    await auditService.logEvent({
      action: "sso_oauth_login",
      eventType: AuditEventType.USER_LOGIN,
      actorId: user._id as DatabaseId,
      actorEmail: user.email,
      actorRole: user.role,
      targetType: "user",
      targetId: user._id as DatabaseId,
      severity: "low",
      tenantId: (user.tenantId as DatabaseId | null | undefined) ?? null,
      details: { provider: "google", method: "oauth", isFirst, mock: isTestOAuthMock },
      result: "success",
    });
  } catch (auditErr) {
    logger.debug("[OAuth] Audit event failed (non-fatal)", auditErr);
  }
}

export const load: PageServerLoad = async ({
  url,
  cookies,
  fetch,
  request,
  getClientAddress,
  locals,
}) => {
  try {
    await dbInitPromise;
    logger.debug("System ready in OAuth load function");
    if (!auth) {
      throw error(500, "Internal Server Error: Authentication system is not initialized");
    }

    logger.debug("OAuth Callback called:");

    // TEST_MODE: allow overriding hasAdminUser via query param for E2E tests (non-prod or verified secret)
    const testSecretHeader =
      request.headers.get("x-test-secret") || url.searchParams.get("__test_secret__");
    const expectedTestSecret = process.env.TEST_API_SECRET || getTestSecret();
    const isVerifiedTestHarness =
      process.env.NODE_ENV !== "production" ||
      Boolean(
        testSecretHeader &&
        expectedTestSecret &&
        timingSafeStringEqual(testSecretHeader, expectedTestSecret),
      );
    const isTestOAuthMock =
      process.env.TEST_MODE === "true" &&
      isVerifiedTestHarness &&
      url.searchParams.has("__test_oauth_mock__");
    const hasAdminUser =
      isTestOAuthMock && url.searchParams.has("__test_is_first__")
        ? false
        : (await auth.getUserCount()) !== 0;
    logger.debug(`First user exists: ${hasAdminUser}`);

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const errorParam = url.searchParams.get("error");
    const errorSubtype = url.searchParams.get("error_subtype");
    const isSecureOAuthCookie =
      url.protocol === "https:" ||
      (url.hostname !== "localhost" &&
        process.env.NODE_ENV !== "development" &&
        process.env.TEST_MODE !== "true");
    const oauthNonceCookieName = isSecureOAuthCookie
      ? "__Host-svelty_oauth_nonce"
      : "svelty_oauth_nonce";

    let token: string | null = null;
    if (isTestOAuthMock && !state) {
      token = url.searchParams.get("__test_token__") || "mock-e2e-token";
    } else if (code) {
      // Callback phase: verify HMAC-signed state and browser-bound HttpOnly nonce cookie
      const verifiedPayload = state ? verifyOAuthState(state) : null;
      const expectedNonce = cookies.get(oauthNonceCookieName);
      if (expectedNonce) {
        cookies.delete(oauthNonceCookieName, { path: "/" });
      }
      if (verifiedPayload && expectedNonce && verifiedPayload.startsWith(`${expectedNonce}:`)) {
        const extractedToken = verifiedPayload.slice(expectedNonce.length + 1);
        token = extractedToken && extractedToken !== "no-token" ? extractedToken : null;
      } else if (verifiedPayload && !expectedNonce && isTestOAuthMock) {
        token = verifiedPayload !== "no-token" ? verifiedPayload : null;
      } else if (state && isTestOAuthMock) {
        token = decodeURIComponent(state);
      } else if (!isTestOAuthMock) {
        throw error(403, "OAuth CSRF validation failed: invalid or expired state parameter");
      }
    } else if (state) {
      // Initial step with invite token in query
      token = verifyOAuthState(state) ?? decodeURIComponent(state);
    }

    const issueOAuthStatePayload = (inviteToken: string | null): string => {
      const nonce = generateUUID();
      cookies.set(oauthNonceCookieName, nonce, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureOAuthCookie,
        maxAge: 600,
      });
      return `${nonce}:${inviteToken || "no-token"}`;
    };

    logger.debug(`Authorization code from URL: ${code}`);
    logger.debug(`Registration token from state: ${token}`);
    logger.debug(`Is First User: ${!hasAdminUser}`);

    // Handle OAuth errors first
    if (errorParam) {
      logger.error(`OAuth Error: ${errorParam}`, {
        error_subtype: errorSubtype,
        url: url.toString(),
      });
      if (errorParam === "interaction_required" || errorParam === "access_denied") {
        const authUrl = await generateGoogleAuthUrl(issueOAuthStatePayload(token), "consent");
        redirect(302, authUrl, { external: true });
      } else {
        throw error(
          400,
          `OAuth Authentication Failed: ${errorParam}: ${errorSubtype || "Unknown error"}`,
        );
      }
    }

    // If no code is present, handle initial OAuth flow
    if (!code) {
      const provider = url.searchParams.get("provider") || "google";
      // For non-first users without a token, show token input form
      if (hasAdminUser && !token) {
        return { isFirstUser: !hasAdminUser, requiresToken: true };
      }

      // First user (no existing users) or invited user with a token: redirect directly to OAuth
      try {
        const statePayload = issueOAuthStatePayload(token);
        const authUrl =
          provider === "github"
            ? await generateGithubAuthUrl(statePayload, "consent")
            : await generateGoogleAuthUrl(statePayload, "consent");
        redirect(302, authUrl, { external: true });
      } catch (err) {
        if (isRedirect(err) || isHttpError(err)) throw err;
        const message = err instanceof Error ? err.message : "OAuth is not configured";
        if (message.includes("not initialized") || message.includes("requires JWT_SECRET_KEY")) {
          logger.warn("OAuth provider is not configured", { provider, message });
          throw error(503, "OAuth authentication is not configured on this server.");
        }
        throw err;
      }
    }

    // Process OAuth callback
    try {
      if (!code) {
        throw error(400, "Authorization code missing");
      }
      logger.debug(`Processing OAuth callback with code: ${code.substring(0, 20)}...`);

      const provider = url.searchParams.get("provider") || "google";

      let googleUser: any;
      let refresh_token: string | null = null;

      if (provider === "github") {
        const githubClientId = getPrivateSettingSync("GITHUB_CLIENT_ID") as string;
        const githubClientSecret = getPrivateSettingSync("GITHUB_CLIENT_SECRET") as string;

        const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: githubClientId,
            client_secret: githubClientSecret,
            code,
          }),
        });

        const tokenData = await tokenResponse.json();
        if (typeof tokenData?.access_token !== "string" || tokenData.access_token.length === 0) {
          throw error(500, "Failed to authenticate with GitHub");
        }

        const authHeaders = { Authorization: `Bearer ${tokenData.access_token}` };
        const [userResponse, emailResponse] = await Promise.all([
          fetch("https://api.github.com/user", { headers: authHeaders }),
          fetch("https://api.github.com/user/emails", { headers: authHeaders }),
        ]);

        if (!userResponse.ok) {
          throw error(500, "Could not retrieve GitHub user information");
        }

        const [githubUser, emails] = await Promise.all([
          userResponse.json(),
          emailResponse.json().catch(() => null),
        ]);
        // GitHub returns an error envelope (not an array) when the token lacks
        // `user:email`; treat that as "no additional emails" instead of a 500.
        const emailList = Array.isArray(emails)
          ? (emails as Array<{ email?: string; primary?: boolean; verified?: boolean }>)
          : [];
        const primaryEmail =
          emailList.find((e) => e.primary && e.verified === true)?.email ||
          emailList.find((e) => e.verified === true)?.email;
        if (!primaryEmail) {
          throw error(400, "No verified email address found on GitHub account");
        }

        googleUser = {
          email: primaryEmail,
          verified_email: true,
          name: githubUser.name || githubUser.login,
          given_name: githubUser.name?.split(" ")[0] || githubUser.login,
          family_name: githubUser.name?.split(" ").slice(1).join(" ") || "",
          picture: githubUser.avatar_url,
          locale: "en",
        };
      } else if (isTestOAuthMock) {
        logger.debug("TEST_MODE OAuth mock active — bypassing Google API calls");
        googleUser = {
          email: url.searchParams.get("__test_email") || "test-user@example.com",
          verified_email: url.searchParams.get("__test_verified_email") !== "false",
          name: url.searchParams.get("__test_name") || "Test User",
          given_name: url.searchParams.get("__test_given_name") || "Test",
          family_name: url.searchParams.get("__test_family_name") || "User",
          picture: url.searchParams.get("__test_picture") || null,
          locale: url.searchParams.get("__test_locale") || "en",
        };
        refresh_token = null;
      } else {
        // Real OAuth flow — exchange code with Google
        const redirectUri = getOAuthRedirectUri();
        const { OAuth2Client } = await loadGoogleAuthLibrary();
        const googleAuthClient = new OAuth2Client(
          getPrivateSettingSync("GOOGLE_CLIENT_ID"),
          getPrivateSettingSync("GOOGLE_CLIENT_SECRET"),
          redirectUri,
        );
        const { tokens } = await googleAuthClient.getToken(code);
        if (typeof tokens?.access_token !== "string" || tokens.access_token.length === 0) {
          throw error(500, "Failed to authenticate with Google");
        }

        logger.debug("Successfully obtained tokens from Google");
        googleAuthClient.setCredentials(tokens);

        // Fetch Google user profile using native fetch
        const userInfoResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        if (!userInfoResponse.ok) {
          throw error(500, "Could not retrieve user information");
        }

        googleUser = await userInfoResponse.json();
        if (!googleUser) {
          throw error(500, "Could not retrieve user information");
        }
        refresh_token = tokens.refresh_token || null;
      }

      let clientIp = "";
      try {
        clientIp = typeof getClientAddress === "function" ? getClientAddress() : "";
      } catch {
        // catch-allow: client address is unavailable in some adapters/tests.
      }

      // Pass the refresh token from the `tokens` object to the handler function.
      await handleGoogleUser(
        googleUser as GoogleUserInfo,
        !hasAdminUser,
        token,
        refresh_token,
        cookies,
        fetch,
        request,
        url,
        isTestOAuthMock,
        clientIp,
        (locals?.tenantId as DatabaseId | null | undefined) ?? null,
      );

      logger.info("Successfully processed OAuth callback and created session");

      // Redirect to the first available collection
      const defaultLanguage = publicEnv.DEFAULT_CONTENT_LANGUAGE || "en";
      const userLanguage = url.searchParams.get("lang") || defaultLanguage;
      const redirectUrl = await contentSystem.getFirstCollectionRedirectUrl(userLanguage);

      const safeTarget = safeRedirect(redirectUrl, "/");
      logger.debug(`Redirecting to: ${safeTarget}`);
      throw redirect(302, safeTarget);
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "status" in err &&
        (err.status === 302 || err.status === 303)
      ) {
        throw err;
      }
      // Preserve explicit HttpErrors (blocked user, hook/policy 403, ...) instead
      // of collapsing every failure into a 500.
      if (isHttpError(err) || isRedirect(err)) throw err;
      const errorMessage =
        err instanceof Error ? err.message : "Unknown error during OAuth callback";
      logger.error("OAuth callback processing error:", {
        error: err,
        stack: err instanceof Error ? err.stack : undefined,
        code,
        token,
      });
      // Provide more specific error messages based on the error type
      if (errorMessage.includes("A valid invitation is required")) {
        throw error(
          403,
          "Admin Invitation Required: This CMS requires an invitation from an administrator to create any new account.",
        );
      }
      if (errorMessage.includes("invitation is invalid, expired, or has already been used")) {
        throw error(
          403,
          "Invalid or Expired Invitation: Your invitation token is invalid, expired, or has already been used.",
        );
      }
      if (errorMessage.includes("Google account email does not match the invitation email")) {
        throw error(
          403,
          "Google Account Email Mismatch: The Google account email does not match the invitation email address.",
        );
      }
      // Provide more detailed error information
      throw error(500, `OAuth Processing Failed: ${errorMessage}`);
    }
  } catch (err) {
    // Check if this is a redirect (which is expected and successful)
    if (
      err &&
      typeof err === "object" &&
      "status" in err &&
      (err.status === 302 || err.status === 303)
    ) {
      logger.info("OAuth flow completed successfully, performing redirect");
      throw err; // Re-throw the redirect
    }

    // Check if this is already a properly formatted error from inner catch blocks
    if (err && typeof err === "object" && "status" in err && "body" in err) {
      logger.debug("Re-throwing formatted error from inner handler");
      throw err;
    }
    const errorMessage = err instanceof Error ? err.message : "Unknown error during OAuth process";
    logger.error("Comprehensive OAuth Error:", {
      message: errorMessage,
      stack: err instanceof Error ? err.stack : "No stack trace",
      fullError: err,
    });
    // Provide more detailed error information for the user
    throw error(500, `OAuth Authentication Failed: ${errorMessage}`);
  }
};

export const actions: Actions = {
  OAuth: async ({ request, cookies, url }) => {
    const data = await request.formData();
    const registrationToken = data.get("token")?.toString() || null;
    try {
      const isSecureOAuthCookie =
        url.protocol === "https:" ||
        (url.hostname !== "localhost" &&
          process.env.NODE_ENV !== "development" &&
          process.env.TEST_MODE !== "true");
      const oauthNonceCookieName = isSecureOAuthCookie
        ? "__Host-svelty_oauth_nonce"
        : "svelty_oauth_nonce";
      const nonce = generateUUID();
      cookies.set(oauthNonceCookieName, nonce, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureOAuthCookie,
        maxAge: 600,
      });
      // Generate OAuth URL with nonce + registration token in signed state parameter
      const authUrl = await generateGoogleAuthUrl(`${nonce}:${registrationToken || "no-token"}`);
      throw redirect(302, authUrl, { external: true });
    } catch (err) {
      if (isRedirect(err) || isHttpError(err)) throw err;
      if (err instanceof Error) {
        const errorMessage = err.message || "Failed to initialize OAuth";
        logger.error("Error during OAuth initialization:", errorMessage);
        throw error(500, errorMessage);
      }
      throw err;
    }
  },
};
