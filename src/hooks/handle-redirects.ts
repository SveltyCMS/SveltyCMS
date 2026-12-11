/**
 * @file src/hooks/handle-redirects.ts
 * @description
 * Hardened redirect middleware with atomic 404 log flushes and cache stampede protection.
 *
 * ### Features:
 * - Tenant-scoped redirect MV lookups with negative caching
 * - Exact-path match first, then cached regex-pattern rules (save-time ReDoS guard)
 * - In-flight coalescing to prevent stampede under cold cache
 * - Buffered 404 hit logging with atomic upsert flush and delta-safe drain
 * - Content-system existence checks for language-prefixed collection paths
 */

import { getDb, isDbConnected } from "@src/databases/db";
import type {
  DatabaseAdapter,
  DatabaseId,
  DatabaseResult,
  BaseEntity,
} from "@src/databases/db-interface";
import { isSystemReady } from "@src/stores/system/state.svelte.ts";
import type { Handle } from "@sveltejs/kit/hooks";
import { logger } from "@utils/logger";
import { getErrorMessage } from "@utils/error-handling";
import { getTenantIdFromHostname } from "@utils/tenant";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { getRequestFlags } from "@utils/hook-utils";
import { locales } from "@src/paraglide/runtime";
import { canonicalRedirectPath, findRegexRedirect } from "@utils/redirects-utils";
import { lazyModule } from "@utils/lazy-module";

/** Pattern rules are cached in-process per tenant; saves invalidate the entry. */
const REGEX_RULE_CACHE_TTL_MS = 60_000;

/** A redirectsMV row (exact-path or pattern rule). */
interface RedirectEntity extends BaseEntity {
  source?: string;
  from?: string;
  target?: string;
  to?: string;
  type?: number;
  isRegex?: boolean;
  active?: boolean;
}

/** A `404_logs` row. */
interface RedirectLogEntity extends BaseEntity {
  path?: string;
  hits?: number;
  lastHit?: Date;
}

/** Cached redirect: either a real row or a negative-cache marker. */
type RedirectCacheEntry = (RedirectEntity & { isNegative?: false }) | { isNegative: true };

/** Adapter view exposing the optional native upsert (SQL adapters only). */
type NativeUpsertAdapter = DatabaseAdapter & {
  upsertNative?: (
    table: string,
    values: Record<string, unknown>,
    conflictTarget: string[],
  ) => Promise<void>;
};

type TimerHandle = ReturnType<typeof setTimeout> | null | undefined;

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

let cachedContentSystem: typeof import("@src/content/index.server").contentSystem | null = null;
async function getContentSystem() {
  if (!cachedContentSystem) {
    const mod = await loadContentModule();
    cachedContentSystem = mod.contentSystem;
  }
  return cachedContentSystem;
}

const LOG_FLUSH_INTERVAL_MS = 10000;
const MAX_LOG_BUFFER_SIZE = 1000;
const logBuffer = new Map<string, { path: string; tenantId: string; hits: number }>();

// Global timer guard to prevent interval leaks on hot-reloads
const TIMER_KEY = Symbol.for("svelty.redirects.timer");

// Cache stampede mitigation: tracks in-flight DB redirect lookups
const inflightRedirectLookups = new Map<string, Promise<RedirectEntity | null>>();
let isFlushing404 = false;

function flush404Logs() {
  if (isFlushing404 || logBuffer.size === 0) return;
  const db = getDb();
  if (!db) return;
  isFlushing404 = true;
  // Snapshot with key + hit count so entries mutated DURING the flush window
  // are retained (their un-flushed delta stays buffered for the next interval).
  const logsToFlush = Array.from(logBuffer.entries()).map(([key, log]) => ({
    key,
    path: log.path,
    tenantId: log.tenantId,
    hits: log.hits,
  }));
  // 🛡️ Do NOT clear the buffer before the async flush completes — a failed
  // flush would silently lose the buffered 404 records. Entries are removed
  // only AFTER a successful write (crash-safe retry on the next interval).

  void (async () => {
    try {
      const table = "404_logs";
      for (const log of logsToFlush) {
        const timestamp = new Date();
        const nativeDb = db as NativeUpsertAdapter;
        if (typeof nativeDb.upsertNative === "function") {
          // Atomic single-statement upsert — no read-modify-write race
          await nativeDb.upsertNative(
            table,
            {
              path: log.path,
              tenantId: log.tenantId,
              hits: log.hits,
              lastHit: timestamp,
            },
            ["path", "tenantId"],
          );
        } else {
          const existing = await db.crud.findOne<RedirectLogEntity>(table, {
            path: log.path,
            tenantId: log.tenantId as DatabaseId,
          });
          if (existing.success && existing.data && existing.data._id) {
            await db.crud.update<RedirectLogEntity>(
              table,
              existing.data._id,
              {
                hits: (existing.data.hits || 0) + log.hits,
                lastHit: timestamp,
              },
              { tenantId: log.tenantId as DatabaseId },
            );
          } else {
            await db.crud.insert<RedirectLogEntity>(
              table,
              { ...log, tenantId: log.tenantId as DatabaseId, lastHit: timestamp },
              { tenantId: log.tenantId as DatabaseId },
            );
          }
        }
      }
      // Subtract the flushed delta: hits that arrived DURING the flush stay
      // buffered for the next interval (strict equality would strand them
      // in the buffer forever once the buffer grew past the snapshot).
      for (const log of logsToFlush) {
        const current = logBuffer.get(log.key);
        if (current) {
          current.hits -= log.hits;
          if (current.hits <= 0) logBuffer.delete(log.key);
        }
      }
    } catch (err) {
      logger.error("[handleRedirects] Failed to flush 404 logs:", err);
      // Buffer retained → retried on the next interval.
    } finally {
      isFlushing404 = false;
    }
  })();
}

function scheduleFlush() {
  if ((globalThis as Record<symbol, TimerHandle>)[TIMER_KEY]) return;
  (globalThis as Record<symbol, TimerHandle>)[TIMER_KEY] = setTimeout(() => {
    (globalThis as Record<symbol, TimerHandle>)[TIMER_KEY] = null;
    flush404Logs();
  }, LOG_FLUSH_INTERVAL_MS);
}

class RedirectIndexService {
  /** Cached active pattern rules per tenant (bounded by rule count, not path count). */
  private regexRules = new Map<string, { at: number; rows: RedirectEntity[] }>();

  async getRedirects(tenantId: string, path: string): Promise<DatabaseResult<RedirectEntity[]>> {
    const db = getDb();
    if (!db)
      return {
        success: false,
        message: "Database not connected",
        error: { code: "NOT_CONNECTED", message: "Database not connected" },
      };
    try {
      const results = await db.crud.findMany<RedirectEntity>(
        "redirectsMV",
        {
          tenantId: tenantId as DatabaseId,
          source: path,
          active: true,
        },
        // The tenant guard checks the OPTIONS, not the filter: without a scope
        // here the lookup is rejected under MULTI_TENANT and silently degrades
        // to "no redirect" (plus a Security Violation on every request).
        { tenantId: tenantId as DatabaseId },
      );
      return { success: true, data: results.success ? results.data || [] : [] };
    } catch (err) {
      const message = getErrorMessage(err);
      return {
        success: false,
        message,
        error: { code: "QUERY_FAILED", message },
      };
    }
  }

  /**
   * Active `isRegex` rows for a tenant. Cached briefly because a miss on every
   * unmatched URL would otherwise re-query the MV on each request.
   */
  async getRegexRules(tenantId: string): Promise<RedirectEntity[]> {
    const cached = this.regexRules.get(tenantId);
    if (cached && Date.now() - cached.at < REGEX_RULE_CACHE_TTL_MS) return cached.rows;

    const db = getDb();
    if (!db) return [];

    try {
      const result = await db.crud.findMany<RedirectEntity>(
        "redirectsMV",
        { tenantId: tenantId as DatabaseId, active: true, isRegex: true },
        { tenantId: tenantId as DatabaseId },
      );
      const rows = result.success ? (result.data ?? []) : [];
      this.regexRules.set(tenantId, { at: Date.now(), rows });
      return rows;
    } catch (err) {
      logger.error("[Redirects] Pattern rule lookup failed:", err);
      return [];
    }
  }

  clearRegexRules(tenantId?: string): void {
    if (tenantId) this.regexRules.delete(tenantId);
    else this.regexRules.clear();
  }
}

const redirectIndexService = new RedirectIndexService();

export const handleRedirects: Handle = async ({ event, resolve }) => {
  const path = event.url.pathname;

  const flags = getRequestFlags(event.locals);
  if (
    flags.isStatic ||
    path.startsWith("/api") ||
    path.startsWith("/cms") ||
    path.startsWith("/_") ||
    path.startsWith("/static") ||
    path.includes(".")
  ) {
    return resolve(event);
  }

  const tenantId =
    event.locals.tenantId || getTenantIdFromHostname(event.url.hostname, false) || "global";

  const cacheKey = `redirect:${path}`;
  let cached = cacheService.getSync<RedirectCacheEntry>(cacheKey, tenantId);
  if (!cached) cached = (await cacheService.get<RedirectCacheEntry>(cacheKey, tenantId)) ?? null;

  const ready = isSystemReady();
  const connected = isDbConnected();
  let hasRedirect = false;
  let redirectEntry: RedirectEntity | null = null;

  if (cached) {
    if (!cached.isNegative) {
      hasRedirect = true;
      redirectEntry = cached as RedirectEntity;
    }
  } else {
    if (connected && ready) {
      const flightKey = `${tenantId}:${cacheKey}`;

      let dbPromise = inflightRedirectLookups.get(flightKey);
      if (!dbPromise) {
        dbPromise = (async () => {
          try {
            const result = await redirectIndexService.getRedirects(tenantId, path);
            return result.success && result.data?.length > 0 ? result.data[0] : null;
          } finally {
            inflightRedirectLookups.delete(flightKey);
          }
        })();
        inflightRedirectLookups.set(flightKey, dbPromise);
      }

      const match = await dbPromise;
      let resolved = match;

      // Exact paths always win; only then evaluate pattern rules for the tenant.
      if (!resolved) {
        const patterns = await redirectIndexService.getRegexRules(tenantId);
        resolved = findRegexRedirect(path, patterns, (row) =>
          String(row?.source ?? row?.from ?? ""),
        );
      }

      if (resolved) {
        redirectEntry = resolved;
        hasRedirect = true;
        await cacheService.set(cacheKey, redirectEntry, 3600, tenantId, CacheCategory.API);
      } else {
        await cacheService.set(cacheKey, { isNegative: true }, 300, tenantId, CacheCategory.API);
      }
    }
  }

  if (hasRedirect && redirectEntry) {
    // 🛡️ SELF-REDIRECT GUARD: a row written straight to the DB (or saved by an
    // older build) can point back at its own source. Following it traps the
    // browser in a redirect loop, so fall through and resolve the path instead.
    const target = redirectEntry.target ?? redirectEntry.to;
    if (
      typeof target === "string" &&
      canonicalRedirectPath(target) === canonicalRedirectPath(path)
    ) {
      logger.warn(`[Redirects] Ignored self-referencing redirect for ${path}`);
    } else {
      return applyRedirect(event.url, redirectEntry);
    }
  }

  // Only record a 404 after the route is known to be missing. Logging a hit
  // for every non-redirected page load (before resolve) pollutes 404_logs.
  const record404 = () => {
    if (!connected || !ready || path === "/favicon.ico") return;
    const logKey = `${tenantId}|${path}`;
    const existingEntry = logBuffer.get(logKey);
    if (existingEntry) {
      existingEntry.hits++;
    } else {
      logBuffer.set(logKey, { path, tenantId, hits: 1 });
    }
    if (logBuffer.size >= MAX_LOG_BUFFER_SIZE) {
      const pendingTimer = (globalThis as Record<symbol, TimerHandle>)[TIMER_KEY];
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        (globalThis as Record<symbol, TimerHandle>)[TIMER_KEY] = null;
      }
      flush404Logs();
    } else {
      scheduleFlush();
    }
  };

  // Validate route exists
  // SvelteKit has already resolved the route (`event.route`) before this
  // middleware runs. Only paths that matched NO route need the legacy
  // allowed-root guard — public site roots (share/shop/cart/checkout/account,
  // the (site) catch-all, locale-prefixed collections, …) all resolve to real
  // routes and must never be short-circuited here.
  const matchedRouteId = event.route?.id;
  const pathSegments = path.split("/").filter(Boolean);
  if (!matchedRouteId && pathSegments.length > 0) {
    const firstSegment = pathSegments[0];
    // 🚀 Use the configured Paraglide locales instead of a hardcoded ["en"].
    const availableLanguages = locales as readonly string[];
    const hasLangPrefix = availableLanguages.includes(firstSegment);
    const allowedRoots = new Set([
      "login",
      "setup",
      "robots.txt",
      "sitemap.xml",
      "favicon.ico",
      "api",
      "cms",
      "static",
      "files",
      "email-previews",
      "ui-test",
      "admin",
      "config",
      "dashboard",
      "mediagallery",
      "user",
    ]);
    const isAllowedRoot = allowedRoots.has(firstSegment);

    if (hasLangPrefix) {
      if (pathSegments.length > 1 && connected && ready) {
        try {
          const contentSystem = await getContentSystem();
          await contentSystem.initialize(tenantId);
          const exists = contentSystem.getCollection(
            "/" + pathSegments.slice(1).join("/"),
            tenantId,
          );
          if (!exists) {
            record404();
            return new Response("Not Found", {
              status: 404,
              headers: { "Content-Type": "text/plain", "X-Robots-Tag": "none" },
            });
          }
        } catch (error) {
          logger.debug("[handle-redirects] suppressed error", error);
        }
      }
    } else if (!isAllowedRoot) {
      record404();
      return new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain", "X-Robots-Tag": "none" },
      });
    }
  }

  const response = await resolve(event);
  if (response.status === 404) record404();
  return response;
};

function applyRedirect(requestUrl: URL, redirect: RedirectEntity) {
  const target = redirect.target;

  // 🛡️ OPEN-REDIRECT GUARD: never follow an absolute URL to a foreign origin.
  // Only same-origin absolute URLs or relative targets are allowed — a poisoned
  // redirectsMV row can never send users to an attacker-controlled site.
  if (typeof target === "string") {
    const isAbsolute = /^https?:\/\//i.test(target) || target.startsWith("//");
    if (isAbsolute) {
      let targetHost: string | null = null;
      try {
        targetHost = new URL(target.startsWith("//") ? `https:${target}` : target).host;
      } catch {
        targetHost = null;
      }
      if (!targetHost || targetHost !== requestUrl.host) {
        logger.warn(`[Redirects] Blocked external redirect to ${target}`);
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain", "X-Robots-Tag": "none" },
        });
      }
    }
  }

  return new Response(null, {
    status: redirect.type || 301,
    headers: { location: target as string },
  });
}

export function invalidateRedirectCache(tenantId: string) {
  redirectIndexService.clearRegexRules(tenantId);
  cacheService.clearByPattern("redirect:", tenantId);
}
