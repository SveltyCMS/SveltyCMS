/**
 * @file src/hooks/handle-local-context.ts
 * @description
 * Unified local context middleware combining zero-latency SDK binding (`locals.cms`)
 * and multi-tenant content system initialization into a single atomic middleware step.
 *
 * Consolidates `handleLocalSdk` + `handleContentInitialization` into one async handle,
 * eliminating redundant middleware promise-wrapping and microtask hopping per request.
 */

import { redirect } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { getDbInitPromise, dbAdapter, isDbConnected } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { contentSystem, ensureContentInitialized } from "@src/content/index.server";
import { getRequestFlags, shouldSkipRouteMiddleware } from "@utils/hook-utils";
import { logger } from "@utils/logger";
import { getErrorMessage } from "@utils/error-handling";
import { getSetupState, peekSetupState, SetupState } from "@utils/server/setup-check";

const WHITELIST_REGEX =
  /^(?:\/[a-z]{2,5}(?:-[a-zA-Z]+)?)?\/(api|_app|files|config|user|dashboard|mediagallery|login|email-previews|admin|setup)(?:\/|$)/;

const tenantInitializationFlights = new Map<string, Promise<void>>();

export const handleLocalContext: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;
  const { locals } = event;
  const flags = getRequestFlags(locals);

  // Short-circuit for static assets and health checks
  if (flags.isStatic || pathname === "/api/system/health" || pathname === "/health") {
    return resolve(event);
  }

  // 1. Bind LocalCMS SDK (locals.cms)
  if (!locals.cms) {
    try {
      if (dbAdapter) {
        const activeAdapter = locals.dbAdapter || dbAdapter;
        locals.cms = LocalCMS.getLocals(activeAdapter, locals);
      } else {
        await getDbInitPromise();
        if (dbAdapter) {
          const activeAdapter = locals.dbAdapter || dbAdapter;
          locals.cms = LocalCMS.getLocals(activeAdapter, locals);
        }
      }
    } catch (dbError) {
      logger.error(`[LocalContext] Database boot failed: ${getErrorMessage(dbError)}`);
      if (!pathname.startsWith("/api/")) {
        locals.dbInitializationError = getErrorMessage(dbError) || String(dbError);
      } else {
        // 🚀 Declare the length of this 62 B envelope: `handleCompression`
        // size-gates on `content-length`, so without it every 503 was negotiated
        // into the streaming tier (a fresh zlib/zstd transform per request) for a
        // body far below the 1 KiB skip-gate. Computed, never hardcoded.
        const unavailableBody = JSON.stringify({
          success: false,
          message: "Database adapter unavailable",
        });
        return new Response(unavailableBody, {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(unavailableBody, "utf8")),
          },
        });
      }
    }
  }

  // 2. Content System Initialization
  const tenantId = locals.tenantId ? String(locals.tenantId) : null;
  // `__setupState` is set by handleSystemState; the sync `peekSetupState()` is
  // the fallback so a known state never pays the async fs/DB read here.
  const setupState = locals.__setupState || peekSetupState() || (await getSetupState());
  locals.__setupConfigExists = setupState !== SetupState.MISSING_CONFIG;

  if (setupState !== SetupState.COMPLETE) {
    return resolve(event);
  }

  // Bootstrap / login / setup: skip content-system + media tenant init.
  // LocalCMS is already bound above; collection schemas stay cold until a
  // content route needs them (the RAM claim on the bootstrap lane).
  if (shouldSkipRouteMiddleware(locals, "media")) {
    return resolve(event);
  }

  if (!isDbConnected()) {
    await getDbInitPromise(false, "CORE");
  }

  // A language-prefixed path or an explicit `/content` segment is a content
  // route: only those need a collection to render. Hoisted so the redirect
  // branch below shares the same predicate.
  const isContentRoute =
    /^\/[a-z]{2,5}(?:-[a-zA-Z]+)?\//.test(pathname) || pathname.includes("/content");

  if (tenantId && !contentSystem.isInitializedForTenant(tenantId)) {
    let initPromise = tenantInitializationFlights.get(tenantId);
    if (!initPromise) {
      initPromise = ensureContentInitialized(tenantId, false)
        .catch((err) => {
          logger.error(`[LocalContext] Tenant init crashed for ${tenantId}: ${err.message}`);
        })
        .finally(() => {
          tenantInitializationFlights.delete(tenantId!);
        });
      tenantInitializationFlights.set(tenantId, initPromise);
    }

    const isApi = pathname.startsWith("/api") && !pathname.includes("/system/");

    if (locals.user && (isContentRoute || isApi || pathname === "/")) {
      await initPromise;
    }
  }

  // Auth & fresh install redirects for SSR page routes
  if (locals.user && !WHITELIST_REGEX.test(pathname)) {
    let collections = contentSystem.getCollections(tenantId);

    if (collections.length === 0 && !contentSystem.isInitializedForTenant(tenantId)) {
      const flightKey = tenantId || "global";
      let activeFlight = tenantInitializationFlights.get(flightKey);
      if (!activeFlight) {
        activeFlight = contentSystem.initialize(tenantId, false).finally(() => {
          tenantInitializationFlights.delete(flightKey);
        });
        tenantInitializationFlights.set(flightKey, activeFlight);
      }
      await activeFlight;
      collections = contentSystem.getCollections(tenantId);
    }

    if (pathname === "/" && !event.url.searchParams.has("preview_token")) {
      if (collections.length > 0) {
        const lang = (locals as { language?: string }).language || "en";
        const firstUrl = await contentSystem.getFirstCollectionRedirectUrl(lang, tenantId);
        if (firstUrl) throw redirect(302, firstUrl);
      }
    } else if (collections.length === 0 && isContentRoute && !WHITELIST_REGEX.test(pathname)) {
      // Only a content route needs a collection. A genuine 404 (`/this-page…`)
      // is not a content route: redirecting it to the builder hid the error page
      // and made the request look like a successful navigation.
      if (locals.isAdmin) {
        throw redirect(302, "/config/collectionbuilder");
      } else {
        throw redirect(302, "/user/profile");
      }
    }
  }

  return resolve(event);
};
