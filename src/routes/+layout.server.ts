/**
 * @file src/routes/+layout.server.ts
 * @description Root server-side layout handler.
 *
 * ### Features
 * - Settings Loading
 * - User Management
 * - Theme Management
 * - Content Versioning
 *
 * ### Security
 * - Settings Loading is cached
 * - User Management is cached
 * - Theme Management is cached
 * - Content Versioning is cached
 */

import { logger } from "@utils/logger";
import type { NavigationNode } from "@src/content";
import { contentSystem } from "@src/content/index.server";
import { contentStore } from "@stores/content-registry.svelte";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { recordEntryAccess } from "@src/services/intelligence/behavioral-learner";
import type { Locale } from "@src/paraglide/runtime";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { loadSettingsCache } from "@src/services/core/settings-service";
import { dev } from "$app/env";
import { version } from "../../package.json";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ cookies, locals, url }) => {
  // Use cached setup status from hooks instead of re-checking
  // The handleSetup hook already sets locals.__setupConfigExists
  const setupMode = locals.__setupConfigExists === false || url.pathname.startsWith("/setup");

  // Fast-path for setup mode - skip ALL CMS initialization
  if (setupMode) {
    return {
      systemLanguage:
        (locals.systemLanguage as Locale) ?? (cookies.get("systemLanguage") as Locale) ?? "en",
      contentLanguage:
        (locals.contentLanguage as Locale) ?? (cookies.get("contentLanguage") as Locale) ?? "en",
      user: null,
      isAdmin: false,
      isMultiTenant: false,
      cspNonce: locals.cspNonce,
      tenantId: null,
      darkMode: locals.darkMode ?? false,
      themePreference:
        (cookies.get("theme") as "system" | "light" | "dark" | undefined) ?? "system",
      navigationStructure: [],
      contentNodes: [],
      contentVersion: 0,
      settings: {
        PKG_VERSION: version,
        siteName: "SveltyCMS Setup",
      },
    };
  }

  // Content-system initialization is independent of settings loading, so start
  // both now and settle them concurrently. Each promise carries its rejection
  // handler in this same tick: a settings failure returns the minimal payload
  // below without waiting on init, and an init failure is re-surfaced inside the
  // content try/catch instead of becoming the page error.
  const settingsPromise = loadSettingsCache();
  const contentInitPromise = contentSystem.initialize(locals.tenantId).then(
    () => null,
    (error: unknown) => error,
  );

  // Wrap settings loading in try-catch for preview mode resilience
  let publicSettings: any;
  try {
    const settingsResult = await settingsPromise;
    publicSettings = settingsResult.public;
  } catch (error) {
    logger.error("[Layout] Settings load failed (preview mode?):", error);
    // Return minimal valid data structure
    return {
      systemLanguage: "en" as Locale,
      contentLanguage: "en" as Locale,
      user: null,
      isAdmin: false,
      isMultiTenant: false,
      cspNonce: locals.cspNonce,
      tenantId: null,
      darkMode: locals.darkMode ?? false,
      themePreference:
        (cookies.get("theme") as "system" | "light" | "dark" | undefined) ?? "system",
      navigationStructure: [],
      contentNodes: [],
      contentVersion: 0,
      settings: {
        PKG_VERSION: version,
        siteName: "SveltyCMS",
      },
    };
  }

  // Extract values for server-side logic
  const baseLocale = publicSettings.BASE_LOCALE;
  const defaultContentLanguage = publicSettings.DEFAULT_CONTENT_LANGUAGE;

  // Private settings only accessible server-side
  const isMultiTenant = isMultiTenantEnabled();

  // Request-scoped language from handleUserPreferences (validated, no global
  // store mutation), falling back to the cookie for setups where the hook did
  // not run (e.g. preview mode resilience).
  const systemLanguage =
    (locals.systemLanguage as Locale) ?? (cookies.get("systemLanguage") as Locale) ?? baseLocale;
  const contentLanguage =
    (locals.contentLanguage as Locale) ??
    (cookies.get("contentLanguage") as Locale) ??
    defaultContentLanguage;

  // Content System Hydration with error handling for preview mode
  let navigationStructure: NavigationNode[] = [];
  let contentVersion = 0;
  let firstCollectionRedirectUrl = "";

  try {
    // Ensure content-manager is initialized before use to guarantee sidebar population.
    // This is critical for the first load after setup. Initialization started above,
    // concurrently with settings loading; awaiting it here keeps the rest of this
    // block ordered after a completed init.
    const contentInitError = await contentInitPromise;
    if (contentInitError) throw contentInitError;

    // Self-heal in-memory contentStore from DB when initialized but empty for this tenant
    // (e.g. after skipReconciliation setup or when nodes were seeded directly in DB).
    if (contentStore.getNodesForTenant(locals.tenantId).length === 0) {
      const dbNodes = await contentSystem
        .getContentStructureFromDatabase("flat", locals.tenantId)
        .catch(() => []);
      if (Array.isArray(dbNodes) && dbNodes.length > 0) {
        const normalizedNodes = dbNodes.map((n) => ({
          ...n,
          tenantId: (n.tenantId || locals.tenantId || "global") as typeof n.tenantId,
        }));
        contentStore.sync(normalizedNodes);
      }
    }

    contentVersion = contentSystem.getContentVersion();
    const tid = locals.tenantId ? String(locals.tenantId) : "global";
    // 🚀 Version-keyed cache for the progressive nav tree: contentStore is
    // epoch-consistent (every content mutation bumps contentVersion), so the
    // tree only changes when the version changes. Mirror the existing
    // `navigation:tree:*` caching used by getNavigationStructure instead of
    // rebuilding the tree on every SSR request.
    const navCacheKey = `navigation:tree:progressive:${tid}:${contentVersion}`;

    // Get the redirect URL for the first collection only on root / entry routes where a fallback redirect is needed
    const needsFirstCollectionRedirect =
      url.pathname === "/" || url.pathname === `/${contentLanguage}` || url.pathname === "/login";

    // The nav-cache read and the first-collection redirect lookup are independent,
    // so start both together. A redirect failure is captured and re-thrown after the
    // navigation tree is applied — the same ordering (and the same populated sidebar)
    // the sequential awaits produced.
    const [cachedNav, redirectOutcome] = await Promise.all([
      cacheService.get<NavigationNode[]>(navCacheKey, locals.tenantId).catch(() => null),
      needsFirstCollectionRedirect
        ? contentSystem
            .getFirstCollectionRedirectUrl(contentLanguage as string, locals.tenantId)
            .then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            )
        : Promise.resolve({ ok: true as const, value: "" }),
    ]);

    if (cachedNav) {
      navigationStructure = cachedNav;
    } else {
      navigationStructure = contentSystem.getNavigationStructureProgressive({
        maxDepth: 1,
        tenantId: locals.tenantId,
      });
      void cacheService
        .set(navCacheKey, navigationStructure, 300, locals.tenantId, CacheCategory.CONTENT, [
          "navigation",
          "navigation:tree",
          `navigation:tree:${tid}`,
        ])
        .catch(() => {});
    }

    if (!redirectOutcome.ok) throw redirectOutcome.error;
    firstCollectionRedirectUrl = redirectOutcome.value || "";
  } catch (error) {
    logger.error("[Layout]ContentSystem error (preview mode?):", error);
    // Continue with empty navigation - don't block page load
  }

  // 🧠 Behavioral learning: track access patterns (fire-and-forget for entry detail)
  try {
    const pathParts = url.pathname.split("/").filter(Boolean);
    if (pathParts.length >= 3) {
      const collectionId = pathParts[1];
      recordEntryAccess(locals.tenantId || "global", collectionId, pathParts[2]);
    }
  } catch {
    /* non-critical */
  }

  return {
    systemLanguage,
    contentLanguage,
    user: locals.user ?? null,
    isAdmin: locals.isAdmin ?? false,
    isMultiTenant,
    cspNonce: locals.cspNonce,
    tenantId: locals.tenantId ?? null,
    darkMode: locals.darkMode ?? false,
    themePreference: (cookies.get("theme") as "system" | "light" | "dark" | undefined) ?? "system",
    navigationStructure,
    // Pre-sanitized client nodes (cached in contentStore until next store mutation)
    contentNodes: contentStore.getClientNodes(locals.tenantId),
    contentVersion,
    // Pass CSRF token for state-changing API calls
    csrfToken:
      cookies.get(
        url.protocol === "https:" || (url.hostname !== "localhost" && !dev)
          ? "__Host-csrf_token"
          : "csrf_token",
      ) ?? null,
    // Pass public settings to client for store initialization
    settings: {
      ...publicSettings,
      PKG_VERSION: version,
      FIRST_COLLECTION_REDIRECT_URL: firstCollectionRedirectUrl,
    },
  };
};
