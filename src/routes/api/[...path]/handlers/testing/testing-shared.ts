/**
 * @file src/routes/api/[...path]/handlers/testing/testing-shared.ts
 * @description Shared response helpers, lazy module loaders, and request context for the
 * split testing handler modules.
 */

import { logger } from "@utils/logger";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseAdapter, DatabaseId } from "@src/databases/db-interface";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { lazyModule } from "@utils/lazy-module";

export const loadSettingsServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/settings-service"),
);

export const loadEngineServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/content/engine.server"),
);

const loadAuthConstantsModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/constants"),
);

export const loadHandleTurboGetModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/turbo-auth-cache"),
);

export const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

export const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

export interface TestingContext {
  event: RequestEvent;
  cms: any;
  tenantId: DatabaseId;
  params: Record<string, any>;
  initializedAdapter: DatabaseAdapter;
  action: string | null | undefined;
}

/**
 * Standard testing response helper
 */
export function rawResponse(data: any, status = 200) {
  // /api/testing is production-gated and stripped from normal builds; only plain
  // { success, message } envelopes are serialized here.
  // codeql[js/stack-trace-exposure]
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Explicit Set-Cookie for session tokens.
 * Playwright APIRequestContext sometimes omits Set-Cookie from response.headers()
 * when cookies only flow through SvelteKit's cookies.set merge — dual-write so
 * E2E extractAndSaveSession / applySessionCookie can always see the header.
 */
function sessionCookieHeader(
  name: string,
  value: string,
  opts: { secure: boolean; sameSite: "Strict" | "Lax"; maxAge: number },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    `SameSite=${opts.sameSite}`,
    `Max-Age=${opts.maxAge}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export async function setTestingSessionCookie(
  event: RequestEvent,
  sessionId: string,
): Promise<{ cookieName: string; isSecure: boolean; setCookieHeader: string }> {
  const { getSessionCookieName, isSecureCookieContext } = await loadAuthConstantsModule();
  const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
  const cookieName = getSessionCookieName(isSecure);
  const sameSite = isSecure ? "strict" : "lax";
  const maxAge = 60 * 60 * 24;
  event.cookies.set(cookieName, sessionId, {
    path: "/",
    httpOnly: true,
    sameSite,
    secure: isSecure,
    maxAge,
  });
  return {
    cookieName,
    isSecure,
    setCookieHeader: sessionCookieHeader(cookieName, sessionId, {
      secure: isSecure,
      sameSite: isSecure ? "Strict" : "Lax",
      maxAge,
    }),
  };
}

/**
 * Invalidate all caches (setup, cache-service, auth, API spec, theme).
 */
export async function invalidateAllCaches(tenantId: DatabaseId) {
  const { invalidateSetupCache } = await import("@src/utils/server/setup-check");
  invalidateSetupCache(false, null);

  try {
    const { cacheService } = await loadCacheServiceModule();
    await cacheService.invalidateAll();

    // A reset wipes the database; every in-process content/schema cache must go
    // with it. These live in module singletons, so `cacheService.invalidateAll()`
    // (L1/L2 key-value cache) never touched them: previously a subsequent test
    // file could resolve a collection from the *previous* file's content-store
    // node — e.g. a schema whose `revision` flag had been re-written from a
    // regenerated source file — and fail order-dependently.
    const { contentStore } = await import("@src/stores/content-registry.svelte");
    contentStore.clear();
    const { clearSchemaCache } =
      await import("@src/services/sdk/namespaces/collections/schema-store");
    clearSchemaCache();

    const { securityResponseService } = await import("@src/services/security/response-service");
    securityResponseService.reset();

    const { invalidateUserCountCache, invalidateRolesCache } =
      await import("@src/databases/auth/authorization-cache");
    await invalidateUserCountCache(tenantId);
    await invalidateRolesCache(tenantId);

    // The settings-service cache is a separate in-memory map — resets wipe the
    // DB rows but not this cache, so post-reset requests would keep serving
    // stale public settings (e.g. SITE_STARTER_ENABLED) until the next boot.
    // Hard-clear: `invalidateSettingsCache` keeps the snapshot for sync readers.
    const { clearSettingsCache } = await loadSettingsServiceModule();
    clearSettingsCache(tenantId);

    const { apiSpecService } = await import("@services/system/api-spec-service");
    await apiSpecService.invalidateCache(tenantId);

    const { ThemeManager } = await import("@src/databases/theme-manager");
    const themeManager = ThemeManager.getInstance();
    if (themeManager.isInitialized()) {
      await themeManager.refresh();
    }
  } catch (err) {
    logger.warn(`[TestingHandler] Non-fatal cache invalidation error: ${err}`);
  }
}

/**
 * Wipe the media folder and recreate it empty.
 */
export async function wipeMediaFolder() {
  // Resolve through the adapter helper so a harness `MEDIA_FOLDER` (E2E/
  // benchmarks) wins over the persisted dev setting. Reading the DB setting
  // directly wiped `./mediaFolder` — the developer's real library — whenever a
  // test run isolated its uploads to another root.
  const { assertHarnessMediaFolderWritable, resolveConfiguredMediaFolder } =
    await import("@utils/media/storage-adapters");
  const mediaRoot = resolveConfiguredMediaFolder() || "mediaFolder";
  assertHarnessMediaFolderWritable(mediaRoot);
  const fullMediaRoot = path.resolve(process.cwd(), mediaRoot);
  assertHarnessMediaFolderWritable(fullMediaRoot);
  if (fs.existsSync(fullMediaRoot)) {
    try {
      await fsp.rm(fullMediaRoot, { recursive: true, force: true });
      await fsp.mkdir(fullMediaRoot, { recursive: true });
    } catch (err) {
      logger.warn(`[TestingHandler] Failed to clear media folder: ${err}`);
    }
  }
}

/**
 * Reset system state stores and rate limit buckets.
 */
export async function resetSystemStores() {
  const { resetSystemState, setSystemState } = await import("@src/stores/system/state.svelte.ts");
  resetSystemState();
  setSystemState("READY", "Test reset completed");
  const { resetInitializationState } = await import("@src/hooks/handle-system-state");
  resetInitializationState();
  try {
    const { resetRateLimitBuckets } = await import("@src/hooks/handle-rate-limit");
    await resetRateLimitBuckets();
  } catch (err) {
    logger.warn(`[TestingHandler] Failed to reset rate limit buckets: ${err}`);
  }
}
