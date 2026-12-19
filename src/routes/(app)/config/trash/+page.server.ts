/**
 * @file src/routes/(app)/config/trash/+page.server.ts
 * @description Server-side logic for the global trash bin.
 *
 * Responsibilities:
 * - Admin-only gate
 * - Load soft-deleted entries across all tenant collections via trash-service
 *   (same read path and projection as `/api/trash`, without an HTTP hop)
 */

import { error } from "@sveltejs/kit";
import type { DatabaseId } from "@src/databases/db-interface";
import { listTrashItems, resolveTrashActorNames } from "@src/services/content/trash-service";
import { logger } from "@utils/logger";
import { requireAdminPage } from "@utils/page-guards.server";
import { rethrow } from "@utils/error-handling";
import type { PageServerLoad } from "./$types";

// SvelteKit rejects non-`_` extra exports from a route module; the unit suite
// imports this alias to pin the shared fallback chain.
export { toTrashItem as _toTrashItem } from "@utils/trash-item";

const TRASH_LIMIT = 50;

export const load = (async ({ locals }) => {
  try {
    requireAdminPage(locals, "trash");

    const tenantId = (locals.tenantId ?? null) as DatabaseId | null;
    const items = await listTrashItems(tenantId, TRASH_LIMIT);

    return { isAdmin: true, items, actorNames: await resolveTrashActorNames(items, tenantId) };
  } catch (err) {
    rethrow(err);
    logger.error("Failed to load trash:", err);
    throw error(500, err instanceof Error ? err.message : String(err));
  }
}) satisfies PageServerLoad;
