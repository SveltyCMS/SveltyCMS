/**
 * @file src/routes/api/graphql/loaders.ts
 * @description
 * High-performance, request-scoped batching infrastructure for SveltyCMS GraphQL layer.
 * Utilizing the native BatchLoader utility to prevent N+1 query patterns.
 */

import type { User } from "@src/databases/auth/types";
import type { DatabaseAdapter, DatabaseId, MediaItem } from "@src/databases/db-interface";
import { isAdmin } from "@src/databases/auth/constants";
import { contentSystem } from "@src/content/index.server";
import { collectionMatrixDecisionForActor } from "@src/services/sdk/namespaces/collections/collection-permission-matrix";
import { BatchLoader } from "@src/utils/server/batch-loader";
import { logger } from "@utils/logger";
import { applyPublicationToQuery } from "@utils/security/publication-policy";
import { collectionTableName } from "@src/databases/core/collection-name";

/**
 * Creates a fresh set of loaders for a single request.
 * Loaders should not be shared across requests to ensure proper tenant isolation
 * and to keep the per-request cache fresh.
 */
export function createLoaders(
  dbAdapter: DatabaseAdapter,
  tenantId: string | null,
  publicationFilter: "published" | "draft" | "all" = "all",
  actor?: { user?: User | null; roles?: unknown },
) {
  let userLoaderInstance: BatchLoader<string | DatabaseId, User | null> | null = null;
  let mediaLoaderInstance: BatchLoader<string | DatabaseId, MediaItem | null> | null = null;

  // --- 3. Dynamic Collection Loader Factory ---
  // We use a Map to store loaders for different collections, ensuring we only
  const BATCH_SIZE = 1000;

  /**
   * Shared chunked BatchLoader factory: runs >1000-ID batches concurrently via `Promise.all`
   * and eliminates duplicated map/error boilerplate across collection, user, and media loaders.
   */
  const createChunkedIdLoader = <T extends { _id?: unknown }>(
    label: string,
    fetchBatch: (
      batchIds: readonly (string | DatabaseId)[],
    ) => Promise<{ success: boolean; data?: T[]; message?: string; error?: unknown }>,
  ) =>
    new BatchLoader<string | DatabaseId, T | null>(async (ids) => {
      try {
        const chunks: Array<readonly (string | DatabaseId)[]> = [];
        if (ids.length <= BATCH_SIZE) {
          chunks.push(ids);
        } else {
          for (let i = 0; i < ids.length; i += BATCH_SIZE) {
            chunks.push(ids.slice(i, i + BATCH_SIZE));
          }
        }

        const results = await Promise.all(chunks.map((batchIds) => fetchBatch(batchIds)));
        const rowMap = new Map<string, T>();

        for (const result of results) {
          if (result.success && Array.isArray(result.data)) {
            for (const row of result.data) {
              if (row?._id) {
                const key = typeof row._id === "string" ? row._id : String(row._id);
                rowMap.set(key, row);
              }
            }
          } else if (!result.success) {
            logger.error(
              `[GraphQL loaders] ${label} failed: ${result.message || "Unknown error"}`,
              result.error,
            );
          }
        }

        return ids.map((id) => rowMap.get(typeof id === "string" ? id : String(id)) ?? null);
      } catch (err: unknown) {
        logger.error(`[GraphQL loaders] ${label} encountered an exception:`, err);
        return ids.map(() => null);
      }
    });

  // create one loader per collection per request.
  const collectionLoaders = new Map<string, BatchLoader<string | DatabaseId, any | null>>();

  const getCollectionLoader = (collectionId: string) => {
    let loader = collectionLoaders.get(collectionId);
    if (!loader) {
      // 🐛 FIX (BUG-01): canonical physical name — the manual `collection_${id}`
      // broke GraphQL loading for hyphenated collection ids (missing table).
      const collectionName = collectionTableName(collectionId);
      loader = createChunkedIdLoader<any>(`collectionLoader for "${collectionId}"`, (batchIds) => {
        const query: Record<string, unknown> = { _id: { $in: batchIds } };
        applyPublicationToQuery(query, publicationFilter);
        return dbAdapter.crud.findMany(collectionName, query, {
          tenantId: tenantId as DatabaseId,
          limit: Math.max(batchIds.length, BATCH_SIZE),
        });
      });
      collectionLoaders.set(collectionId, loader);
    }
    return loader;
  };

  // --- 4. Inverse Relation Loader Factory ---
  // Relation resolvers call this once per parent row; caching per request keeps
  // those calls on one batch queue so `$in` receives every parent id.
  const createInverseLoaderInstance = (
    collectionName: string,
    foreignKeyField: string,
    collectionPermissions?: unknown,
  ) =>
    new BatchLoader<string | DatabaseId, any[]>(async (parentIds) => {
      try {
        // Enforce collection read permission matrix for non-admin actors.
        if (!isAdmin(actor?.user)) {
          const resolvedPermissions =
            collectionPermissions ??
            contentSystem.getCollection(collectionName, tenantId ?? undefined)?.permissions;
          if (
            resolvedPermissions &&
            collectionMatrixDecisionForActor(
              resolvedPermissions as Record<string, Record<string, boolean>>,
              { user: actor?.user, roles: actor?.roles },
              "read",
            ) === "deny"
          ) {
            return parentIds.map(() => []);
          }
        }

        const query: Record<string, unknown> = {
          [foreignKeyField]: { $in: parentIds },
        };
        applyPublicationToQuery(query, publicationFilter);
        const result = await dbAdapter.crud.findMany(collectionName, query, {
          tenantId: tenantId as DatabaseId,
          limit: Math.max(parentIds.length * 50, 1000),
        });
        if (!result.success || !result.data) {
          if (!result.success) {
            logger.error(
              `[GraphQL loaders] inverseLoader for "${collectionName}.${foreignKeyField}" failed: ${result.message || "Unknown error"}`,
              result.error,
            );
          }
          return parentIds.map(() => []);
        }
        const groupMap = new Map<string, any[]>();
        for (const row of result.data) {
          const fk = String((row as any)[foreignKeyField] ?? "");
          if (!groupMap.has(fk)) groupMap.set(fk, []);
          groupMap.get(fk)!.push(row);
        }
        return parentIds.map((id) => groupMap.get(String(id)) || []);
      } catch (err: any) {
        logger.error(
          `[GraphQL loaders] inverseLoader for "${collectionName}.${foreignKeyField}" encountered an exception:`,
          err,
        );
        return parentIds.map(() => []);
      }
    });

  const inverseLoaders = new Map<string, ReturnType<typeof createInverseLoaderInstance>>();

  const getInverseLoader = (
    collectionName: string,
    foreignKeyField: string,
    collectionPermissions?: unknown,
  ) => {
    // NUL separator: no collection name or field name can forge another pair's key.
    const key = `${collectionName}\u0000${foreignKeyField}`;
    let loader = inverseLoaders.get(key);
    if (!loader) {
      loader = createInverseLoaderInstance(collectionName, foreignKeyField, collectionPermissions);
      inverseLoaders.set(key, loader);
    }
    return loader;
  };

  return {
    /** 🚀 LAZY INITIALIZATION: Only instantiates when accessed in a resolver context */
    get userLoader() {
      if (!userLoaderInstance) {
        userLoaderInstance = createChunkedIdLoader<User>("userLoader", (batchIds) =>
          dbAdapter.crud.findByIds<User>("users", batchIds as DatabaseId[], {
            tenantId: tenantId as DatabaseId,
            limit: Math.max(batchIds.length, BATCH_SIZE),
          }),
        );
      }
      return userLoaderInstance;
    },

    /** 🚀 LAZY INITIALIZATION: Only instantiates when accessed in a resolver context */
    get mediaLoader() {
      if (!mediaLoaderInstance) {
        mediaLoaderInstance = createChunkedIdLoader<MediaItem>("mediaLoader", (batchIds) =>
          dbAdapter.crud.findByIds<MediaItem>("media", batchIds as DatabaseId[], {
            tenantId: tenantId as DatabaseId,
            limit: Math.max(batchIds.length, BATCH_SIZE),
          }),
        );
      }
      return mediaLoaderInstance;
    },

    collectionLoader: {
      get: getCollectionLoader,
    },

    /** Batch inverse relation lookups: one findMany($in) per tick instead of N queries */
    createInverseLoader: getInverseLoader,
  };
}

export type GraphQLContextLoaders = ReturnType<typeof createLoaders>;
