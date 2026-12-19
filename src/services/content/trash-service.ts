/**
 * @file src/services/content/trash-service.ts
 * @description Service layer for loading soft-deleted content entries across tenant collections.
 *
 * Features:
 * - Aggregates soft-deleted items across all registered collections for a tenant
 * - Normalizes rows with `toTrashItem` and sorts newest-deleted first
 * - Resolves `deletedBy` actor IDs to human-readable display names via LocalCMS auth
 */

import { contentSystem } from "@src/content/index.server";
import { collectionTableName } from "@src/databases/core/collection-name";
import { dbAdapter } from "@src/databases/db";
import type { DatabaseId } from "@src/databases/db-interface";
import { LocalCMS } from "@src/services/sdk";
import { logger } from "@utils/logger";
import { toTrashItem, type TrashItem } from "@utils/trash-item";

const DEFAULT_TRASH_LIMIT = 50;

/** Display-name priority for a resolved actor: full name → username → email. */
function userDisplayName(user: {
  firstName?: string;
  lastName?: string;
  username?: string;
  email?: string;
}): string | undefined {
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  return fullName || user.username || user.email || undefined;
}

/**
 * Load soft-deleted entries across all tenant collections, newest first.
 */
export async function listTrashItems(
  tenantId: DatabaseId | null | undefined,
  limit = DEFAULT_TRASH_LIMIT,
): Promise<TrashItem[]> {
  const schemas = await contentSystem.getCollections(tenantId ?? undefined);
  if (!dbAdapter?.crud) return [];

  const results = await Promise.all(
    schemas
      .filter((schema) => Boolean(schema._id))
      .map(async (schema) => {
        const collectionId = String(schema._id);
        const result = await dbAdapter.crud.findMany(
          collectionTableName(collectionId),
          { isDeleted: true },
          { tenantId, includeDeleted: true, limit: limit * 2 },
        );
        return result.success && Array.isArray(result.data)
          ? result.data.map((item) => toTrashItem(item, collectionId, schema.name || collectionId))
          : [];
      }),
  );

  return results
    .flat()
    .sort((a, b) => new Date(b.deletedAt ?? 0).getTime() - new Date(a.deletedAt ?? 0).getTime())
    .slice(0, limit);
}

/**
 * Resolve `deletedBy` user IDs to display names.
 *
 * Lookups are bounded to the distinct IDs on the page and tenant-scoped; an ID
 * that no longer resolves (deleted user, legacy row) stays unresolved and falls
 * back to the raw ID in the UI.
 */
export async function resolveTrashActorNames(
  items: readonly TrashItem[],
  tenantId: DatabaseId | null | undefined,
): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const item of items) {
    const actor = item.deletedBy?.trim();
    if (actor && actor.toLowerCase() !== "system") ids.add(actor);
  }

  const names: Record<string, string> = {};
  if (ids.size === 0 || !dbAdapter?.auth) return names;

  const cms = new LocalCMS(dbAdapter);
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const result = await cms.auth.getUserById(id, { tenantId });
        const user = result.success ? result.data : null;
        const name = user ? userDisplayName(user) : undefined;
        if (name) names[id] = name;
      } catch (err) {
        // A missing/renamed user must not fail the whole trash listing.
        logger.debug(`[Trash] Could not resolve actor ${id}`, err);
      }
    }),
  );

  return names;
}
