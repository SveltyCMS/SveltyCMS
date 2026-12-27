/**
 * @file src/routes/(app)/config/collectionbuilder/+page.server.ts
 * @description Server-side logic for Collection Builder page authentication and authorization.
 *
 * Updates:
 * - Uses the enhanced functional contentSystem facade.
 * - Centralized permission checking for all actions using a helper function.
 * - Standardized error handling for consistency across load/actions.
 */

// System Logger
import { contentSystem } from "@src/content/index.server";
// Auth - Use cached roles from locals instead of global config
import { hasCollectionBuilderPermission } from "@src/databases/auth/permissions";
import { error, fail, isRedirect, isHttpError } from "@sveltejs/kit";
import { logger } from "@utils/logger";
import { AuditEventType, auditLogService } from "@src/services/security/audit-service";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import type { Actions, PageServerLoad } from "./$types";
import { serializeStructureNodes } from "./collectionbuilder-local.server";
import { isSystemCollection } from "@utils/system-collections";
import { parseIdList, parseJsonArray, parseOperations } from "./collectionbuilder-utils";

/**
 * @internal Helper function to enforce collection builder permissions.
 * @throws {Error} If user lacks required permission or is not logged in.
 */
function requireCollectionBuilderPermission(locals: App.Locals): void {
  const user = getAuthenticatedUser(locals);
  const { roles: tenantRoles, isAdmin } = locals;
  if (!hasCollectionBuilderPermission(user, tenantRoles, isAdmin)) {
    logger.warn("[CollectionBuilder] Permission denied for action.", {
      userId: user._id,
    });
    throw error(403, "Insufficient permissions to manage collections");
  }
}

export const load: PageServerLoad = async ({ locals }) => {
  try {
    const user = getAuthenticatedUser(locals);
    const { isAdmin, tenantId } = locals;

    requireCollectionBuilderPermission(locals);

    if (!contentSystem.isInitialized) {
      try {
        await contentSystem.initialize(tenantId, true);
      } catch (err) {
        // Never hard-500 the builder when the content engine is still warming
        // after setup (observed: fresh installs got “collections can't be
        // found” 500s). Log and fall through to the empty-state self-heal.
        logger.warn(
          "[CollectionBuilder] Content engine init failed — rendering empty structure:",
          err,
        );
      }
    }

    let contentStructure = await contentSystem
      .getContentStructureFromDatabase("flat", tenantId)
      .catch((err) => {
        logger.warn("[CollectionBuilder] Structure read failed — treating as empty:", err);
        return [] as never[];
      });

    // Self-heal empty DB after a skipReconciliation setup — one full refresh only.
    if ((!contentStructure || contentStructure.length === 0) && contentSystem.isInitialized) {
      logger.warn(
        "[CollectionBuilder] No content nodes found despite system being initialized. Triggering refresh...",
      );
      try {
        await contentSystem.refresh(tenantId, false, false);
        contentStructure = await contentSystem.getContentStructureFromDatabase("flat", tenantId);
      } catch (err) {
        logger.warn(
          "[CollectionBuilder] Self-heal refresh failed — rendering empty structure:",
          err,
        );
        contentStructure = [];
      }
    }

    if (!Array.isArray(contentStructure)) {
      logger.error("[CollectionBuilder] contentStructure is not an array!", {
        type: typeof contentStructure,
      });
    } else if (
      contentStructure.length > 0 &&
      (await contentSystem.getContentStructure(tenantId)).length === 0
    ) {
      // Keep the server-side contentStore in sync with DB structure so the root
      // layout and sidebar never see an empty store when DB nodes exist.
      const normalizedNodes = contentStructure.map((n) => ({
        ...n,
        tenantId: (n.tenantId || tenantId || "global") as typeof n.tenantId,
      }));
      contentSystem.sync(normalizedNodes);
    }

    // Deduplicate by normalized `nodeType:path` so a seed + refresh ID mismatch
    // never renders the same collection (e.g. "Pages") twice in Collection Builder.
    if (Array.isArray(contentStructure) && contentStructure.length > 1) {
      const byKey = new Map<string, (typeof contentStructure)[number]>();
      for (const node of contentStructure) {
        const key = `${node.nodeType ?? "collection"}:${String(node.path ?? node._id ?? "").toLowerCase()}`;
        const existing = byKey.get(key);
        if (!existing || (!existing.collectionDef && node.collectionDef)) {
          byKey.set(key, node);
        }
      }
      if (byKey.size < contentStructure.length) {
        logger.debug(
          `[CollectionBuilder] Deduplicated ${contentStructure.length - byKey.size} duplicate content node(s)`,
        );
        contentStructure = Array.from(byKey.values());
      }
    }

    const serializedStructure = serializeStructureNodes(contentStructure || []);
    const userId = user._id?.toString();

    return {
      user: {
        id: userId || "missing-user-id",
        email: user.email,
        username: user.username,
        role: user.role,
        avatar: user.avatar,
        locale: user.locale,
        isAdmin,
      },
      contentStructure: serializedStructure,
    };
  } catch (err) {
    // Re-throw SvelteKit's special error/redirect objects (they are NOT instanceof Error)
    if (isRedirect(err) || isHttpError(err)) {
      throw err;
    }
    if (err instanceof Error && "status" in err) {
      throw err;
    }
    const message = `Error in load function: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(message, {
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw error(500, message);
  }
};

export const actions: Actions = {
  deleteCollections: async ({ request, locals }) => {
    requireCollectionBuilderPermission(locals);

    const formData = await request.formData();
    const ids = parseIdList(parseJsonArray(formData.get("ids")));

    if (!ids) {
      return fail(400, { message: "Invalid IDs for deletion" });
    }

    try {
      const currentStructure = await contentSystem.getContentStructureFromDatabase(
        "flat",
        locals.tenantId,
      );

      // Guard: reject deletion of any system collection BEFORE upsertContentNodes
      for (const id of ids) {
        const node = (currentStructure || []).find(
          (n: { _id?: { toString(): string } }) => n._id?.toString() === id,
        );
        if (node && "path" in node && isSystemCollection(node.path)) {
          return fail(400, { message: `System collection cannot be deleted: ${node.path}` });
        }
      }

      const idSet = new Set(ids);
      const operations = (currentStructure || [])
        .filter((node: { _id?: { toString(): string }; path?: string }) =>
          idSet.has(node._id?.toString() ?? ""),
        )
        .map((node: { path?: string }) => ({
          type: "delete" as const,
          node: { path: node.path ?? "" },
        }));

      await contentSystem.upsertContentNodes(operations, locals.tenantId);
      await contentSystem.refresh(locals.tenantId);
      const { invalidateFirstCollectionPathCache } =
        await import("@utils/server/collection-utils.server");
      invalidateFirstCollectionPathCache();

      void auditLogService
        .logEvent({
          action: "collection_schema_deleted",
          eventType: AuditEventType.SCHEMA_DELETED,
          actorId: (locals.user?._id ?? null) as import("@src/content/types").DatabaseId | null,
          actorEmail: locals.user?.email || "unknown",
          actorRole: locals.user?.role,
          targetType: "collection_schema",
          tenantId: (locals.tenantId ?? null) as import("@src/content/types").DatabaseId | null,
          details: {
            deletedIds: ids,
            deletedPaths: operations.map((op) => op.node.path),
          },
        })
        .catch((err) => logger.debug("[DeleteCollections] schema audit failed", err));

      return { success: true };
    } catch (err) {
      if (isRedirect(err) || isHttpError(err)) throw err;
      logger.error("Error deleting collections:", err);
      return fail(500, { message: "Failed to delete collections" });
    }
  },

  saveConfig: async ({ request, locals }) => {
    requireCollectionBuilderPermission(locals);

    const formData = await request.formData();
    const operations = parseOperations(parseJsonArray(formData.get("items")));

    if (!operations) {
      return fail(400, { message: "Invalid items for save" });
    }

    try {
      const { executeGuiStructureSave } = await import("./collectionbuilder-local.server");
      return await executeGuiStructureSave(locals.tenantId ?? null, operations);
    } catch (err) {
      if (isRedirect(err) || isHttpError(err)) throw err;
      logger.error("Error saving config:", err);
      return fail(500, { message: "Failed to save configuration" });
    }
  },
};
