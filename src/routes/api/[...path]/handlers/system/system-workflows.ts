/**
 * @file src/routes/api/[...path]/handlers/system/system-workflows.ts
 * @description Workflow definition/transition and automation-flow routes.
 */

import { logger } from "@src/utils/logger";
import { AppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { Role } from "@src/databases/auth/types";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { getCallerRoles } from "@src/databases/auth/permissions";
import { successResponse } from "../base";
import {
  requireAdminUser,
  requireAuthenticatedUser,
  requireTenant,
  resolveRequestTenant,
} from "./system-shared";
import { nowISODateString } from "@utils/date";

/**
 * --- WORKFLOWS (content lifecycle FSM definitions) ---
 */
export async function handleWorkflowRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url } = event;

  // 🛡️ SECURITY: Admin for definition CRUD (POST/DELETE); authenticated for GET/PATCH.
  // PATCH = content operations (transition/claim) and is authorized inside the
  // workflow service per transition (base permission, requiredRole, assignee lock).
  const user = ["GET", "OPTIONS", "PATCH"].includes(request.method)
    ? requireAuthenticatedUser(event)
    : requireAdminUser(event, "Admin access required for workflow management");

  const tid = requireTenant(tenantId) || undefined;

  const { workflowService } = await import("@src/services/background/workflow-service");

  const userRoles = (user as { roles?: unknown }).roles;
  // `event.locals.roles` holds the ENTIRE tenant role catalog (for admin UI and
  // `hasPermissionWithRoles`). Narrow to the caller's own roles before entering
  // WorkflowService so an editor can never satisfy `requiredRole: ["reviewer"]`.
  const catalogRoles = Array.isArray(event.locals.roles)
    ? event.locals.roles
    : Array.isArray(userRoles)
      ? (userRoles as Role[])
      : [];
  const actorRoles = getCallerRoles(user, catalogRoles);

  // PATCH = entry state transition OR assignee assignment (content ops, not definition CRUD)
  if (request.method === "PATCH") {
    const body = await request.json().catch(() => ({}));
    const entryId = body.entryId as string | undefined;
    const targetStateId = body.targetStateId as string | undefined;
    const collectionId = (body.collectionId as string | undefined) || undefined;
    if (!entryId) {
      throw new AppError("entryId is required", 400);
    }

    // Assignee handoff / self-claim: PATCH with assigneeId and no targetStateId.
    if (body.assigneeId && !targetStateId) {
      const assigned = await workflowService.assign(
        entryId,
        body.assigneeId as string,
        user,
        tid,
        actorRoles,
      );
      assigned.actorNames = await workflowService.resolveActorNames(assigned, tid);
      return successResponse(event, assigned);
    }

    if (!targetStateId) {
      throw new AppError("targetStateId or assigneeId is required", 400);
    }
    const instance = await workflowService.transition(
      entryId,
      targetStateId,
      user,
      actorRoles,
      tid,
      body.comment as string | undefined,
      body.assigneeId as string | undefined,
      collectionId,
    );
    const workflow = await workflowService.getWorkflowForCollection(
      instance.collectionId || (collectionId as string),
      tid,
    );
    if (workflow) {
      const entryAuthorId = await workflowService.resolveEntryAuthorId(
        instance.collectionId || (collectionId as string),
        entryId,
        tid,
      );
      instance.allowedTransitions = workflowService.getTransitionOptions(
        workflow,
        instance,
        user,
        actorRoles,
        entryAuthorId,
      );
    }
    instance.actorNames = await workflowService.resolveActorNames(instance, tid);
    return successResponse(event, instance);
  }

  if (request.method === "GET") {
    if (url.searchParams.get("queue") === "mine") {
      const items = await workflowService.getPendingQueue(user, actorRoles, tid);
      return successResponse(event, items);
    }

    const collectionId = url.searchParams.get("collectionId") || segments[1];
    const entryId = url.searchParams.get("entryId");

    if (entryId) {
      const instance = await workflowService.getWorkflowInstance(
        entryId,
        tid,
        url.searchParams.get("collectionId") || undefined,
      );
      if (instance) {
        const workflow = await workflowService.getWorkflowForCollection(instance.collectionId, tid);
        if (workflow) {
          // The UI must only offer steps the actor may actually run: the
          // per-actor verdict (allowed + reason) travels with the instance.
          const entryAuthorId = await workflowService.resolveEntryAuthorId(
            instance.collectionId,
            entryId,
            tid,
          );
          instance.allowedTransitions = workflowService.getTransitionOptions(
            workflow,
            instance,
            user,
            actorRoles,
            entryAuthorId,
          );
        }
        instance.actorNames = await workflowService.resolveActorNames(instance, tid);
      }
      return successResponse(event, instance);
    }

    if (collectionId && collectionId !== "list") {
      const def = await workflowService.getWorkflowForCollection(collectionId, tid);
      return successResponse(event, def);
    }

    throw new AppError("collectionId or entryId query parameter required", 400);
  }

  if (request.method === "POST") {
    const body = await request.json();
    if (!body?.collectionId) {
      throw new AppError("collectionId is required", 400);
    }
    const saved = await workflowService.saveWorkflow(body, user, tid);
    return successResponse(event, saved, body._id ? 200 : 201);
  }

  if (request.method === "DELETE") {
    const id = segments[1] || url.searchParams.get("id");
    if (!id) throw new AppError("Workflow id required", 400);
    // `force` is the admin's explicit "delete anyway": the rows stay enrolled,
    // they are marked `needs_migration` with their trail instead of silently
    // losing the gate they were judged by.
    const force = url.searchParams.get("force") === "true";
    const result = await workflowService.deleteWorkflow(id, user, tid, { force });
    return successResponse(event, {
      success: true,
      deleted: id,
      enrolled: result.enrolled,
      flagged: result.flagged,
    });
  }

  throw new AppError(`Method ${request.method} not allowed for workflows`, 405);
}

export async function handleAutomationRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request } = event;
  // 🛡️ SECURITY: Admin verification for automation management (401 before 403).
  // Defense-in-depth: handler-level check independent of the middleware pipeline.
  requireAdminUser(event, "Admin access required for automation management");

  if (process.env.VERBOSE_TESTS === "true") {
    logger.debug(
      `[handleAutomationRoutes] Method: ${request.method}, segments: ${segments.join(",")}, tenantId: ${tenantId}`,
    );
  }

  const effectiveTenantId = resolveRequestTenant(event, tenantId, event.locals.user);
  const id = segments[1]; // Corrected index: namespace is [0], id is [1]

  const { automationService: service } =
    await import("@src/services/background/automation/automation-service");

  if (request.method === "GET") {
    if (!id || id === "list")
      return successResponse(event, await service.getFlow(undefined as any, effectiveTenantId));

    if (segments[2] === "logs")
      return successResponse(event, await service.getLogs(id, effectiveTenantId));

    const flow = await service.getFlow(id, effectiveTenantId);
    if (!flow) throw new AppError("Automation flow not found", 404);
    return successResponse(event, flow);
  }

  if (request.method === "POST") {
    if (segments[2] === "test") {
      const flow = await service.getFlow(id, effectiveTenantId);
      if (!flow) throw new AppError("Automation flow not found", 404);
      const testPayload = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const result = await service.executeFlow(flow, {
        event: "entry:create",
        data: testPayload,
        timestamp: nowISODateString(),
        tenantId: effectiveTenantId,
      });
      return successResponse(event, result);
    }
    return successResponse(
      event,
      await service.saveFlow(await request.json(), effectiveTenantId),
      201,
    );
  }

  if ((request.method === "DELETE" || request.method === "PATCH") && id) {
    const flow = await service.getFlow(id, effectiveTenantId);
    if (!flow) throw new AppError("Automation flow not found", 404);

    if (request.method === "DELETE") {
      await service.deleteFlow(id, effectiveTenantId);
      return successResponse(event, { success: true });
    }

    if (request.method === "PATCH") {
      return successResponse(
        event,
        await service.saveFlow({ ...flow, ...(await request.json()) }, effectiveTenantId),
      );
    }
  }

  throw new AppError(`Automation route not implemented`, 404);
}
