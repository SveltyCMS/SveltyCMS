/**
 * @file src/services/cache/redirect-cache.server.ts
 * @description Tenant-scoped redirect index lookup and cache invalidation service.
 *
 * Extracted from `src/hooks/handle-redirects.ts` so redirect admin routes,
 * redirect-manager plugins, and test seeding can invalidate redirect caches
 * without importing SvelteKit hook middleware.
 *
 * Features:
 * - Tenant-scoped `redirectsMV` exact-path lookups via `db.crud.findMany`
 * - In-process TTL cache for active `isRegex` pattern rules per tenant
 * - Unified `invalidateRedirectCache(tenantId)` clearing both pattern rules and L1/L2 entries
 */

import { getDb } from "@src/databases/db";
import type { BaseEntity, DatabaseId, DatabaseResult } from "@src/databases/db-interface";
import { cacheService } from "@src/databases/cache/cache-service";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";

/** Pattern rules are cached in-process per tenant; saves invalidate the entry. */
const REGEX_RULE_CACHE_TTL_MS = 60_000;

/** A redirectsMV row (exact-path or pattern rule). */
export interface RedirectEntity extends BaseEntity {
  source?: string;
  from?: string;
  target?: string;
  to?: string;
  type?: number;
  isRegex?: boolean;
  active?: boolean;
}

class RedirectIndexService {
  /** Cached active pattern rules per tenant (bounded by rule count, not path count). */
  private regexRules = new Map<string, { at: number; rows: RedirectEntity[] }>();

  async getRedirects(tenantId: string, path: string): Promise<DatabaseResult<RedirectEntity[]>> {
    const db = getDb();
    if (!db) {
      return {
        success: false,
        message: "Database not connected",
        error: { code: "NOT_CONNECTED", message: "Database not connected" },
      };
    }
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

export const redirectIndexService = new RedirectIndexService();

export function invalidateRedirectCache(tenantId: string): void {
  redirectIndexService.clearRegexRules(tenantId);
  cacheService.clearByPattern("redirect:", tenantId);
}
