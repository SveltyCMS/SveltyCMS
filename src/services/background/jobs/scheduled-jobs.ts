/**
 * @file src/services/background/jobs/scheduled-jobs.ts
 * @description Background job handler for publishing scheduled content.
 */

import { getDb } from "@src/databases/db";
import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import type { Role } from "@src/databases/auth/types";
import { StatusTypes } from "@src/content/types";
import { nowISODateString } from "@utils/date";
import { logger } from "@utils/logger";
import { cacheService } from "@src/databases/cache/cache-service";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { lazyModule } from "@utils/lazy-module";
import type { DatabaseId } from "@src/databases/db-interface";
import type { JobHandler } from "./job-queue-service";

const loadWorkflowService = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/workflow-service"),
);
const loadWebhookService = /* @__PURE__ */ lazyModule(() => import("../webhook-service"));

export const scheduledPublishHandler: JobHandler = async (_payload, _job) => {
  const db = getDb();
  if (!db) return;

  // 1. Connection Guard
  if (typeof db.isConnected === "function" && !db.isConnected()) return;

  // 2. Ensure content module is ready
  if (db.ensureContent) {
    try {
      await db.ensureContent();
    } catch {
      return;
    }
  }

  const systemOpts = withSystemScope("scheduler");

  // 3. Find scheduled items
  const result = await db.content.nodes.getStructure("flat", {
    filter: { status: StatusTypes.schedule } as any,
    ...systemOpts,
  });

  if (!(result.success && result.data)) return;

  const now = Date.now();
  const nodesToPublish = result.data.filter((node) => {
    const n = node as any;
    const scheduledTime = n.data?._scheduled || n._scheduled;
    return scheduledTime && Number(scheduledTime) <= now;
  });

  if (nodesToPublish.length === 0) return;

  logger.info(`[ScheduledJob] Found ${nodesToPublish.length} items ready for publishing`);

  // 4a. Validate relation fields — ensure no referenced entries are still draft.
  // Pre-collect relation IDs first so we skip the full-table structure scan when
  // none of the scheduled items reference any relations.
  const NODE_ID_REGEX = /^[0-9a-fA-F]{24}$/;
  const relationIdsByNode = new Map<(typeof nodesToPublish)[number], Set<string>>();
  const allRelationIds = new Set<string>();
  let hasAnyRelations = false;

  for (const node of nodesToPublish) {
    const nodeData = (node as any).data || {};
    const relationIds = new Set<string>();

    for (const value of Object.values(nodeData)) {
      if (typeof value === "string" && NODE_ID_REGEX.test(value)) {
        relationIds.add(value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string" && NODE_ID_REGEX.test(item)) {
            relationIds.add(item);
          }
        }
      }
    }

    if (relationIds.size > 0) {
      hasAnyRelations = true;
      for (const relationId of relationIds) allRelationIds.add(relationId);
    }
    relationIdsByNode.set(node, relationIds);
  }

  const nodeStatusById = new Map<string, string>();
  if (hasAnyRelations && allRelationIds.size > 0) {
    // Resolve only the referenced ids rather than reading every node, which used
    // to load the whole structure table just to look up a handful of statuses.
    const allNodesResult = await db.content.nodes.getStructure("flat", {
      filter: { _id: { $in: [...allRelationIds] } },
      ...systemOpts,
    });
    if (allNodesResult.success && allNodesResult.data) {
      for (const n of allNodesResult.data) {
        nodeStatusById.set((n as any)._id, (n as any).status || StatusTypes.draft);
      }
    }
  }

  const validNodes: typeof nodesToPublish = [];

  for (const node of nodesToPublish) {
    const relationIds = relationIdsByNode.get(node);
    let hasDraftRelation = false;
    if (relationIds && relationIds.size > 0) {
      for (const relId of relationIds) {
        const relStatus = nodeStatusById.get(relId);
        if (relStatus === StatusTypes.draft) {
          logger.warn(
            `[ScheduledJob] Skipping publish of "${node.name}" (${node._id}) — ` +
              `related entry ${relId} is still in draft status`,
          );
          hasDraftRelation = true;
          break;
        }
      }
    }

    if (!hasDraftRelation) {
      validNodes.push(node);
    }
  }

  if (validNodes.length === 0) {
    logger.info(`[ScheduledJob] No items passed relation validation, nothing to publish`);
    return;
  }

  if (validNodes.length < nodesToPublish.length) {
    logger.info(
      `[ScheduledJob] Proceeding with ${validNodes.length} of ${nodesToPublish.length} items after relation validation`,
    );
  }

  // 4b. Publish validated items as the user who scheduled them.
  // A node with no actor is skipped — the sweep must not publish as system.
  // Hoist lazy service imports outside the loop and resolve in parallel.
  const [{ workflowService }, { webhookService }] = await Promise.all([
    loadWorkflowService(),
    loadWebhookService(),
  ]);

  for (const node of validNodes) {
    try {
      const nodeData = (node as any).data || {};
      const scheduledBy = nodeData._scheduledBy || (node as any)._scheduledBy;
      if (typeof scheduledBy !== "string" || !scheduledBy) {
        logger.warn(`[ScheduledJob] Skipping ${node._id}: scheduled entry has no actor`);
        continue;
      }

      const collectionId = node.collectionDef?._id || node.collectionDef?.name;
      const userResult = await db.auth.getUserById(scheduledBy as DatabaseId, {
        tenantId: node.tenantId,
      });
      if (!userResult?.success || !userResult.data) {
        logger.warn(`[ScheduledJob] Skipping ${node._id}: scheduling user is gone`);
        continue;
      }

      const schedulingUser = userResult.data;
      const isLockedOut =
        Boolean(schedulingUser.blocked) ||
        (typeof schedulingUser.lockoutUntil === "string" &&
          Date.parse(schedulingUser.lockoutUntil) > Date.now());
      if (isLockedOut) {
        logger.warn(`[ScheduledJob] Skipping ${node._id}: scheduling user is locked or blocked`);
        continue;
      }

      const rawRoles =
        typeof db.auth.getAllRoles === "function"
          ? await db.auth.getAllRoles({ tenantId: node.tenantId })
          : [];
      const roles: Role[] = Array.isArray(rawRoles)
        ? rawRoles
        : rawRoles &&
            typeof rawRoles === "object" &&
            "data" in rawRoles &&
            Array.isArray((rawRoles as { data?: unknown }).data)
          ? (rawRoles as { data: Role[] }).data
          : [];

      if (
        !isAdmin(schedulingUser) &&
        !hasPermissionWithRoles(schedulingUser, "content:publish", roles)
      ) {
        logger.warn(
          `[ScheduledJob] Skipping ${node._id}: scheduling user lacks content:publish permission`,
        );
        continue;
      }

      if (collectionId) {
        try {
          await workflowService.assertPublishAllowed(
            String(collectionId),
            node.tenantId ? String(node.tenantId) : undefined,
            schedulingUser,
            String(node._id),
          );
        } catch (gateErr) {
          logger.warn(
            `[ScheduledJob] Skipping ${node._id}: publication gate refused (${
              gateErr instanceof Error ? gateErr.message : String(gateErr)
            })`,
          );
          continue;
        }
      }

      logger.info(`[ScheduledJob] Publishing scheduled item: ${node.name} (${node._id})`);

      const updateData = {
        status: StatusTypes.publish,
        data: {
          ...nodeData,
          _scheduled: null,
        },
        updatedAt: nowISODateString(),
      };

      if (node.path) {
        // 🛡️ TENANT ISOLATION: `path` is per-tenant; scope the update so a scheduled
        // publish can't touch another tenant's node (and doesn't throw under MULTI_TENANT).
        await db.content.nodes.update(node.path, updateData as any, {
          tenantId: node.tenantId as any,
        });
        webhookService.trigger(
          "entry:publish",
          {
            id: node._id,
            collection: node.collectionDef?.name || "unknown",
            title: node.name,
          },
          node.tenantId || "",
        );

        // Invalidate cache for this collection after successful publish
        await cacheService
          .invalidateCollection(node.collectionDef?.name || "unknown")
          .catch(() => {});
      } else {
        logger.warn(`[ScheduledJob] Node ${node._id} has no path, skipping publish`);
      }
    } catch (err) {
      logger.error(`[ScheduledJob] Failed to publish scheduled item ${node._id}:`, err);
    }
  }
};

/**
 * Periodic maintenance job: purge expired session/token rows and sweep the
 * in-memory session store. Replaces the old unwired `session-cleanup.ts` timer
 * — running inside the job queue means failures are logged and retried like
 * any other background job, and it is disabled in benchmark mode.
 */
export const sessionCleanupHandler: JobHandler = async (_payload, _job) => {
  const db = getDb();
  if (!db || !db.auth) return;
  if (typeof db.isConnected === "function" && !db.isConnected()) return;

  const cleaned: string[] = [];

  // 1. Purge expired DB session + token rows (implemented by all adapters)
  for (const method of ["deleteExpiredSessions", "deleteExpiredTokens"] as const) {
    if (typeof (db.auth as any)[method] === "function") {
      try {
        const r = await (db.auth as any)[method]();
        if (r?.success) cleaned.push(`${method}=${r.data}`);
      } catch (err) {
        logger.warn(`[SessionCleanup] ${method} failed: ${(err as Error).message}`);
      }
    }
  }

  // 2. Rotated-session cleanup (Mongo only; SQL adapters no-op)
  if (typeof (db.auth as any).cleanupRotatedSessions === "function") {
    try {
      const r = await (db.auth as any).cleanupRotatedSessions();
      if (r?.success) cleaned.push(`cleanupRotatedSessions=${r.data}`);
    } catch (err) {
      logger.warn(`[SessionCleanup] cleanupRotatedSessions failed: ${(err as Error).message}`);
    }
  }

  // 3. Sweep the in-memory session store (lazy get() expires entries on read;
  //    the periodic sweep reclaims entries that are never accessed again)
  try {
    const { getDefaultSessionStore } = await import("@src/databases/auth/session-manager");
    const store = getDefaultSessionStore();
    if (store && typeof (store as any).cleanup === "function") {
      (store as any).cleanup();
    }
  } catch {
    // Non-critical — store cleanup is best-effort
  }

  if (cleaned.length > 0) {
    logger.debug(`[SessionCleanup] ${cleaned.join(", ")}`);
  }
};
