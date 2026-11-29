/**
 * @file src/routes/setup/+page.server.ts
 * @description Server-side logic for the setup page including Server Functions (Remote Functions).
 * Note: Route protection is handled by the handleSetup middleware in hooks.server.ts
 */

import { version as pkgVersion } from "@root/package.json";
import { fail, redirect } from "@sveltejs/kit";
import { getSetupState, invalidateSetupCache, SetupState } from "@utils/server/setup-check";
import type { Actions, PageServerLoad } from "./$types";
import inlangSettings from "@root/project.inlang/settings.json";

const loadAuthConstantsModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/constants"),
);

import {
  testDatabaseConnection,
  seedDatabase,
  completeSetup,
  testEmailConnection,
  testRedisConnection,
} from "@src/services/setup/setup.server";
import {
  SETUP_TOKEN_COOKIE,
  SETUP_TOKEN_COOKIE_MAX_AGE,
  createSetupTokenProof,
  isSetupTokenRequired,
  readSetupTokenFromRequest,
  verifySetupToken,
} from "@src/services/setup/setup-token.server";
import { lazyModule } from "@utils/lazy-module";

// Database driver mapping
const DRIVER_PACKAGES = {
  mongodb: "mongoose",
  "mongodb+srv": "mongoose",
  postgresql: "postgres",
  mysql: "mysql2",
  mariadb: "mysql2",
  sqlite: "bun:sqlite",
} as const;

type DatabaseType = keyof typeof DRIVER_PACKAGES;

export const load: PageServerLoad = async ({ locals, cookies, url }) => {
  if ((await getSetupState()) === SetupState.COMPLETE) {
    throw redirect(302, "/login");
  }

  const { clearAllSessionCookies, isSecureCookieContext } = await loadAuthConstantsModule();
  clearAllSessionCookies(cookies, "/");

  const setupTokenRequired = isSetupTokenRequired();
  const providedToken = url.searchParams.get("setup_token");
  if (setupTokenRequired && providedToken && verifySetupToken(providedToken)) {
    // Unlock flow: `/setup?setup_token=<SETUP_TOKEN>` is exchanged once for an
    // HttpOnly proof cookie, so later wizard POSTs carry the credential without
    // putting the secret in every payload. Returning normally (not a redirect)
    // keeps the load contract stable; the cookie is the credential from now on.
    cookies.set(SETUP_TOKEN_COOKIE, createSetupTokenProof(providedToken), {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: isSecureCookieContext(url.protocol, url.hostname),
      maxAge: SETUP_TOKEN_COOKIE_MAX_AGE,
    });
    // Strip the secret from the address bar, browser history and Referer
    // headers; the HttpOnly proof cookie is the credential from here on.
    throw redirect(303, url.pathname);
  }

  const availableLanguages: string[] = inlangSettings.locales || ["en", "de"];

  return {
    theme: locals.theme,
    darkMode: locals.darkMode,
    // Seed the wizard's production URL from the request origin instead of a
    // hard-coded localhost default (the browser and server share this origin).
    origin: url.origin,
    availableLanguages,
    // Non-secret hint only — never return the token or its proof.
    setupTokenRequired,
    settings: {
      PKG_VERSION: pkgVersion,
    },
  };
};

function parseJsonField<T>(
  fd: FormData,
  key: string,
  fallback?: T,
): { ok: true; value: T } | { ok: false; error: string } {
  const raw = fd.get(key);
  if (raw === null || raw === "") {
    if (fallback !== undefined) return { ok: true, value: fallback };
    return { ok: false, error: `Missing required field "${key}"` };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `Field "${key}" must be a JSON string` };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    return { ok: false, error: `Invalid JSON in field "${key}"` };
  }
}

export const actions: Actions = {
  testDatabase: async ({ request, cookies }) => {
    const fd = await request.formData();
    const formToken = fd.get("setupToken");
    const setupToken =
      typeof formToken === "string" && formToken.length > 0
        ? formToken
        : readSetupTokenFromRequest(request, cookies);
    if (!verifySetupToken(setupToken)) {
      return fail(403, { success: false, error: "Invalid setup token" });
    }
    const parsedConfig = parseJsonField<Parameters<typeof testDatabaseConnection>[0]>(fd, "config");
    if (!parsedConfig.ok) return fail(400, { success: false, error: parsedConfig.error });
    const createIfMissing = fd.get("createIfMissing") === "true";
    const allowOverwrite = fd.get("allowOverwrite") === "true";
    const ownsDatabase = fd.get("ownsDatabase") === "true";
    return testDatabaseConnection(
      parsedConfig.value,
      createIfMissing,
      allowOverwrite,
      ownsDatabase,
    );
  },
  seedDatabase: async ({ request, cookies }) => {
    const fd = await request.formData();
    const formToken = fd.get("setupToken");
    const setupToken =
      typeof formToken === "string" && formToken.length > 0
        ? formToken
        : readSetupTokenFromRequest(request, cookies);
    if (!verifySetupToken(setupToken)) {
      return fail(403, { success: false, error: "Invalid setup token" });
    }
    const parsedConfig = parseJsonField<Parameters<typeof seedDatabase>[0]>(fd, "config");
    if (!parsedConfig.ok) return fail(400, { success: false, error: parsedConfig.error });
    const parsedSystem = parseJsonField<Parameters<typeof seedDatabase>[1]>(fd, "system", {});
    if (!parsedSystem.ok) return fail(400, { success: false, error: parsedSystem.error });
    return seedDatabase(parsedConfig.value, parsedSystem.value);
  },
  completeSetup: async ({ request, cookies, url }) => {
    const fd = await request.formData();
    const parsedPayload = parseJsonField<{
      database: Parameters<typeof completeSetup>[0];
      admin: Parameters<typeof completeSetup>[1];
      system?: Parameters<typeof completeSetup>[2];
      emailSettings?: Parameters<typeof completeSetup>[3];
    }>(fd, "data");
    if (!parsedPayload.ok) return fail(400, { success: false, error: parsedPayload.error });
    const payload = parsedPayload.value;

    // Explicit form field wins (headless submissions); otherwise the header /
    // proof cookie path from readSetupTokenFromRequest supplies the credential.
    const formToken = fd.get("setupToken");
    const setupToken =
      typeof formToken === "string" && formToken.length > 0
        ? formToken
        : readSetupTokenFromRequest(request, cookies);
    if (!verifySetupToken(setupToken)) {
      return fail(403, { success: false, error: "Invalid setup token" });
    }

    const result = await completeSetup(
      payload.database,
      payload.admin,
      payload.system || {},
      payload.emailSettings || {},
      { setupToken: setupToken ?? undefined },
    );
    if (result.success && result.sessionCookie) {
      const { getSessionCookieName, isSecureCookieContext } = await loadAuthConstantsModule();
      const isSecure = isSecureCookieContext(url.protocol, url.hostname);
      const cookieName = getSessionCookieName(isSecure);
      cookies.set(cookieName, result.sessionCookie.value, {
        ...result.sessionCookie.attributes,
        secure: isSecure,
        sameSite: isSecure ? "strict" : "lax",
        path: "/",
      } as any);
      invalidateSetupCache(false, true);
    }
    return result;
  },
  testEmail: async ({ request }) => {
    const fd = await request.formData();
    const parsedConfig = parseJsonField<Parameters<typeof testEmailConnection>[0]>(fd, "config");
    if (!parsedConfig.ok) return fail(400, { success: false, error: parsedConfig.error });
    return testEmailConnection(parsedConfig.value);
  },
  testRedis: async ({ request }) => {
    const fd = await request.formData();
    const host = (fd.get("host") as string) || "localhost";
    const port = parseInt((fd.get("port") as string) || "6379", 10);
    const password = ((fd.get("password") ?? fd.get("security")) as string) || undefined;
    return testRedisConnection(host, Number.isFinite(port) ? port : 6379, password);
  },
  installDriver: async ({ request }) => {
    const formData = await request.formData();
    const dbType = formData.get("dbType") as DatabaseType;

    if (!(dbType && DRIVER_PACKAGES[dbType]) || dbType === "sqlite") {
      return {
        success: true,
        message: "No driver installation needed (or invalid type).",
      };
    }

    const packageName = DRIVER_PACKAGES[dbType];

    try {
      await import(/* @vite-ignore */ packageName);
      return {
        success: true,
        message: `Driver ${packageName} is already installed.`,
        alreadyInstalled: true,
        package: packageName,
      };
    } catch {
      return {
        success: false,
        error: `Driver ${packageName} is not installed.`,
      };
    }
  },
};
