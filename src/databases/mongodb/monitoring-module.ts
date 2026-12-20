/**
 * @file src/databases/mongodb/monitoring-module.ts
 * @description Monitoring module for MongoDB.
 */

import { DatabaseModule } from "../core/base-adapter";
import type {
  BaseQueryOptions,
  CacheOptions,
  DatabaseId,
  IMonitoringAdapter,
} from "../db-interface";
import type { MongoAdapterCore } from "./adapter-core";
import { cacheService } from "@src/databases/cache/cache-service";
import type { CacheCategory } from "@src/databases/cache/types";

type TenantOrOptions = DatabaseId | null | BaseQueryOptions;

interface MongoCacheSetOptions extends CacheOptions {
  category?: CacheCategory;
}

interface MongoServerStatus {
  opLatencies?: { reads?: { latency?: number } };
  connections?: { current?: number };
  opcounters?: { query?: number };
}

function unwrapTenantId(input?: TenantOrOptions): string | undefined {
  const raw = typeof input === "object" && input !== null ? input.tenantId : input;
  return raw ? String(raw) : undefined;
}

export class MongoMonitoringModule
  extends DatabaseModule<MongoAdapterCore>
  implements IMonitoringAdapter
{
  cache = {
    get: <T>(key: string) =>
      cacheService.get<T>(key).then((data) => ({ success: true as const, data: data ?? null })),
    set: <T>(key: string, value: T, options?: MongoCacheSetOptions) =>
      cacheService
        .set(key, value, options?.ttl, undefined, options?.category, options?.tags)
        .then(() => ({ success: true as const, data: undefined })),
    delete: (key: string) =>
      cacheService.delete(key).then(() => ({ success: true as const, data: undefined })),
    clear: (tags?: string[]) =>
      (tags ? cacheService.clearByTags(tags) : cacheService.invalidateAll()).then(() => ({
        success: true as const,
        data: undefined,
      })),
    invalidateCollection: (collection: string, optionsOrTenantId?: TenantOrOptions) =>
      cacheService
        .invalidateCollection(collection, unwrapTenantId(optionsOrTenantId))
        .then(() => ({ success: true as const, data: undefined })),
    invalidateCategory: (category: string, optionsOrTenantId?: TenantOrOptions) =>
      cacheService
        .invalidateByCategory(category as CacheCategory, unwrapTenantId(optionsOrTenantId))
        .then(() => ({ success: true as const, data: undefined })),
    getVersion: (optionsOrTenantId?: TenantOrOptions) =>
      cacheService
        .getGlobalVersion(unwrapTenantId(optionsOrTenantId))
        .then((v) => ({ success: true as const, data: v })),
    incrementVersion: (optionsOrTenantId?: TenantOrOptions) =>
      cacheService
        .incrementGlobalVersion(unwrapTenantId(optionsOrTenantId))
        .then((v) => ({ success: true as const, data: v })),
  };

  performance = {
    getMetrics: async () => {
      const db = this.adapter.connection?.db;
      const stats: MongoServerStatus = db ? await db.admin().serverStatus() : {};
      return {
        success: true as const,
        data: {
          averageQueryTime: stats.opLatencies?.reads?.latency || 0,
          cacheHitRate: 0, // Calculated elsewhere
          connectionPoolUsage: stats.connections?.current || 0,
          queryCount: stats.opcounters?.query || 0,
          slowQueries: [],
        },
      };
    },
    clearMetrics: () => Promise.resolve({ success: true as const, data: undefined }),
    enableProfiling: (_enabled: boolean) =>
      Promise.resolve({ success: true as const, data: undefined }),
    getSlowQueries: (_limit?: number) => Promise.resolve({ success: true as const, data: [] }),
  };
}
