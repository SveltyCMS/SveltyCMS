/**
 * @file src/plugins/pagespeed/service.ts
 * @description Google PageSpeed Insights cached result retrieval.
 *
 * Features:
 * - Batch-retrieve cached PageSpeed results for entry lists
 */

import type { DatabaseId, IDBAdapter } from "@databases/db-interface";
import { logger } from "@utils/logger";
import type { PageSpeedResult } from "./types";

/**
 * Batch-retrieve cached results for entry lists.
 */
export async function getMultipleCachedResults(
  dbAdapter: IDBAdapter,
  entryIds: string[],
  collectionId: string,
  language: string,
  device: "mobile" | "desktop",
  tenantId: string,
): Promise<Map<string, PageSpeedResult>> {
  const resultMap = new Map<string, PageSpeedResult>();

  try {
    const queryResult = await dbAdapter.crud.findMany<PageSpeedResult>(
      "pluginPagespeedResults",
      {
        entryId: { $in: entryIds },
        collectionId,
        language,
        device,
        tenantId: (tenantId as DatabaseId) || null,
      },
      { limit: entryIds.length },
    );

    if (queryResult.success && queryResult.data) {
      for (const item of queryResult.data) {
        resultMap.set(item.entryId, item);
      }
    }
  } catch (error) {
    logger.error("Failed to batch-retrieve PageSpeed results", {
      error,
      entryIds,
    });
  }

  return resultMap;
}
