/**
 * @file src/services/content/history-service.ts
 * @description
 * Unified History Service handling revisions and version state management.
 */

import { contentSystem } from "@src/content/index.server";
import { dbAdapter as dbAdapterInstance } from "@src/databases/db";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { pubSub } from "../background/pub-sub";
import { logger } from "@utils/logger";
import { collectionTableName } from "@src/databases/core/collection-name";
import { nowISODateString } from "@utils/date";

export class HistoryService {
  // === Version State Management ===

  /**
   * Gets the current version for a tenant.
   */
  static async getVersion(tenantId?: string | null): Promise<number> {
    if (!dbAdapterInstance) return 0;
    const result = await dbAdapterInstance.monitoring.cache.getVersion(tenantId as any);
    return result.success ? result.data : 0;
  }

  /**
   * Atomically increments the version and broadcasts the change.
   */
  static async bumpVersion(tenantId?: string | null): Promise<number> {
    if (!dbAdapterInstance) return 0;
    const result = await dbAdapterInstance.monitoring.cache.incrementVersion(tenantId as any);

    if (result.success) {
      const newVersion = result.data;
      pubSub.publish("contentStructureUpdated", {
        version: newVersion,
        timestamp: nowISODateString(),
        affectedCollections: ["*"], // System-wide for now
        changeType: "update",
        tenantId: tenantId || null,
      });
      logger.debug(
        `[HistoryService] Bumped version to ${newVersion} for tenant: ${tenantId || "global"}`,
      );
      return newVersion;
    }
    logger.error(
      `[HistoryService] Failed to bump version for tenant: ${tenantId}`,
      result.success === false ? result.error : "Unknown error",
    );
    return 0;
  }

  // === Revision Management ===

  /**
   * Shared logic for retrieving revisions
   */
  static async getRevisions({
    collectionId,
    entryId,
    tenantId,
    dbAdapter,
    page = 1,
    limit = 10,
  }: {
    collectionId: string;
    entryId: string;
    tenantId: string;
    dbAdapter: IDBAdapter;
    page?: number;
    limit?: number;
  }) {
    const schema = await contentSystem.getCollection(collectionId, tenantId);
    if (!schema) {
      return { success: false, error: { message: "Collection not found" } };
    }

    // --- MULTI-TENANCY SECURITY CHECK ---
    if (isMultiTenantEnabled()) {
      // 🐛 FIX (BUG-01): canonical physical name — manual `collection_${id}`
      // breaks for hyphenated ids; collectionTableName normalizes.
      const collectionName = collectionTableName(schema._id as string);
      const entryResult = await dbAdapter.crud.findMany(collectionName, {
        _id: entryId,
        tenantId,
      } as Record<string, unknown>);
      if (!(entryResult.success && entryResult.data) || entryResult.data.length === 0) {
        return { success: false, error: { message: "Entry not found" } };
      }
    }

    try {
      const revisionResult = await dbAdapter.content.revisions.getHistory(
        entryId as unknown as DatabaseId,
        {
          page,
          pageSize: limit,
          ...(tenantId ? { tenantId: tenantId as DatabaseId } : {}),
        },
      );
      return revisionResult;
    } catch (err: any) {
      logger.error(`[HistoryService] Failed to retrieve history for entry ${entryId}:`, err);
      // Return a safe fallback to prevent the UI from crashing when encountering ghost/orphan references
      return {
        success: false,
        error: {
          message:
            err.message || "Failed to retrieve history. A related entity may have been deleted.",
        },
        data: [], // Fallback data to prevent downstream null-pointer exceptions
      };
    }
  }
}
