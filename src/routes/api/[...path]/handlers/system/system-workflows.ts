/**
 * @file src/routes/api/[...path]/handlers/system/system-workflows.ts
 * @description Workflow definition/transition and automation-flow routes.
 */

import { logger } from "@src/utils/logger";
import { AppError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { Role } from "@src/databases/auth/types";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { resolveCallerRoles } from "@src/databases/auth/permissions";
import type { AutomationFlow } from "@src/services/background/automation/types";
import { successResponse, validateRequestBody } from "../base";
import {
  array,
  boolean,
  number,
  object,
  optional,
  picklist,
  record,
  string,
  unknown,
} from "valibot";
import {
  requireAdminUser,
  requireAuthenticatedUser,
  requireTenant,
  resolveRequestTenant,
} from "./system-shared";
import { nowISODateString } from "@utils/date";
import { generateUUID as uuidv4 } from "@utils/native-utils";
import {
  REDACTED_PLACEHOLDER,
  mergeRedactedHeaders,
  redactHeaders,
} from "@src/services/background/webhook-service";

/**
 * Redacts `operations[].config.{secret,headers}` on automation flow responses
 * so HMAC secrets and Authorization/API-key headers are never echoed back.
 */
export function redactAutomationFlow<T extends { operations?: unknown }>(flow: T): T {
  if (!flow || typeof flow !== "object" || !Array.isArray(flow.operations)) {
    return flow;
  }
  const redactedOps = flow.operations.map((op) => {
    if (!op || typeof op !== "object") return op;
    const opObj = op as Record<string, unknown>;
    const cfg = opObj.config;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return op;
    const cfgObj = cfg as Record<string, unknown>;
    const nextCfg: Record<string, unknown> = { ...cfgObj };
    if ("secret" in nextCfg) {
      const hadSecret = Boolean(nextCfg.secret);
      delete nextCfg.secret;
      nextCfg.hasSecret = hadSecret;
    }
    if (nextCfg.headers && typeof nextCfg.headers === "object" && !Array.isArray(nextCfg.headers)) {
      nextCfg.headers = redactHeaders(nextCfg.headers as Record<string, string>);
    }
    return { ...opObj, config: nextCfg };
  });
  return { ...flow, operations: redactedOps };
}

/**
 * Restores stored `operations[].config.{secret,headers}` when an update omits
 * `secret` or echoes `""` / `"[REDACTED]"`.
 */
export function restoreRedactedAutomationSecrets(
  incomingOps: unknown,
  existingOps: unknown,
): unknown {
  if (!Array.isArray(incomingOps) || !Array.isArray(existingOps)) {
    return incomingOps;
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const op of existingOps) {
    if (op && typeof op === "object" && typeof (op as { id?: unknown }).id === "string") {
      byId.set((op as { id: string }).id, op as Record<string, unknown>);
    }
  }
  return incomingOps.map((op, index) => {
    if (!op || typeof op !== "object") return op;
    const opObj = op as Record<string, unknown>;
    const cfg = opObj.config;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return op;
    const existingOp =
      (typeof opObj.id === "string" ? byId.get(opObj.id) : undefined) ??
      (existingOps[index] && typeof existingOps[index] === "object"
        ? (existingOps[index] as Record<string, unknown>)
        : undefined);
    const existingCfg =
      existingOp?.config && typeof existingOp.config === "object"
        ? (existingOp.config as Record<string, unknown>)
        : undefined;
    if (!existingCfg) return op;

    const nextCfg: Record<string, unknown> = { ...(cfg as Record<string, unknown>) };
    const incomingSecret = nextCfg.secret;
    if (
      (incomingSecret === undefined ||
        incomingSecret === "" ||
        incomingSecret === REDACTED_PLACEHOLDER) &&
      typeof existingCfg.secret === "string"
    ) {
      nextCfg.secret = existingCfg.secret;
    }
    delete nextCfg.hasSecret;

    if (nextCfg.headers && typeof nextCfg.headers === "object" && !Array.isArray(nextCfg.headers)) {
      const existingHeaders =
        existingCfg.headers &&
        typeof existingCfg.headers === "object" &&
        !Array.isArray(existingCfg.headers)
          ? (existingCfg.headers as Record<string, string>)
          : undefined;
      nextCfg.headers = mergeRedactedHeaders(
        nextCfg.headers as Record<string, string>,
        existingHeaders,
      );
    } else if (nextCfg.headers === undefined && existingCfg.headers !== undefined) {
      nextCfg.headers = existingCfg.headers;
    }

    return { ...opObj, config: nextCfg };
  });
}

// Prototype-pollution guard for request-derived merges. `JSON.parse` can carry an
// own `__proto__` / `constructor` / `prototype` key that a later spread or assign
// writes through [[Set]]. Strip them recursively before a request body is merged
// into a persisted definition.
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function sanitizeMergeValue(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeMergeValue(item, depth + 1));
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (PROTO_KEYS.has(key)) continue;
    result[key] = sanitizeMergeValue(record[key], depth + 1);
  }
  return result;
}

/**
 * Automation flow write contract. The previous handler forwarded the raw body
 * to `saveFlow`, so an object-shaped `operations` was persisted and then took
 * the Automations page down (`flow.operations.map is not a function`), and a
 * body `id` could override the URL id on PATCH (editing another flow).
 */
const AutomationTriggerSchema = object({
  type: optional(picklist(["event", "schedule", "manual"])),
  events: optional(array(string())),
  collections: optional(array(string())),
  cron: optional(string()),
  cronLabel: optional(string()),
});

const AutomationOperationSchema = object({
  id: optional(string()),
  type: string(),
  label: optional(string()),
  stopOnError: optional(boolean()),
  config: optional(record(string(), unknown())),
});

const AutomationFlowInputSchema = object({
  id: optional(string()),
  name: optional(string()),
  description: optional(string()),
  active: optional(boolean()),
  trigger: optional(AutomationTriggerSchema),
  operations: optional(array(AutomationOperationSchema)),
  lastTriggered: optional(string()),
  triggerCount: optional(number()),
  failureCount: optional(number()),
  createdAt: optional(string()),
  updatedAt: optional(string()),
  tenantId: optional(string()),
});

/**
 * Body for an unsaved-flow test: the full flow payload plus an optional trigger
 * payload snapshot. The flow is never persisted — `executeFlow` runs it
 * in-memory so admins can dry-run a draft before creating it.
 */
const AutomationTestInputSchema = object({
  flow: AutomationFlowInputSchema,
  payload: optional(record(string(), unknown())),
});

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
  const actorRoles = resolveCallerRoles(
    event.locals,
    Array.isArray(userRoles) ? (userRoles as Role[]) : undefined,
  );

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
    // Gating is a property of having a workflow, not an opt-in extra: a NEW
    // definition created through the API gates publishing unless the caller
    // explicitly disarms it. Existing definitions keep their stored value when
    // the field is omitted. Collections with no definition stay ungated by
    // design — there is nothing to approve against.
    const isNewDefinition = !body._id && !body.id;
    const safeBody = sanitizeMergeValue(body) as typeof body;
    const definition =
      isNewDefinition && safeBody.gatePublication === undefined
        ? { ...safeBody, gatePublication: true }
        : safeBody;
    const saved = await workflowService.saveWorkflow(definition, user, tid);
    return successResponse(event, saved, isNewDefinition ? 201 : 200);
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

  const effectiveTenantId = await resolveRequestTenant(event, tenantId, event.locals.user);
  const id = segments[1]; // Corrected index: namespace is [0], id is [1]

  const { automationService: service } =
    await import("@src/services/background/automation/automation-service");

  if (request.method === "GET") {
    if (!id || id === "list") {
      const flows = await service.getFlow(undefined as any, effectiveTenantId);
      return successResponse(
        event,
        Array.isArray(flows)
          ? flows.map((f) => redactAutomationFlow(f))
          : redactAutomationFlow(flows as AutomationFlow),
      );
    }

    if (segments[2] === "logs")
      return successResponse(event, await service.getLogs(id, effectiveTenantId));

    const flow = await service.getFlow(id, effectiveTenantId);
    if (!flow) throw new AppError("Automation flow not found", 404);
    return successResponse(event, redactAutomationFlow(flow as AutomationFlow));
  }

  if (request.method === "POST") {
    // Unsaved-flow test: `/api/automations/test` (no persisted id). Accepts the
    // full flow payload so an admin can dry-run a draft before creating it.
    if (id === "test" && segments.length === 2) {
      const body = await validateRequestBody(event, AutomationTestInputSchema);
      const flow = body.flow;
      const testPayload = body.payload ?? {};

      if (!Array.isArray(flow.operations) || flow.operations.length === 0) {
        raise(400, "Automation must have at least one operation to test");
      }
      if (!flow.trigger || typeof flow.trigger !== "object") {
        raise(400, "Automation must have a trigger to test");
      }

      const tempFlow: AutomationFlow = {
        id: uuidv4(),
        name: typeof flow.name === "string" && flow.name.trim() ? flow.name : "Untitled automation",
        description: typeof flow.description === "string" ? flow.description : undefined,
        active: true,
        trigger: {
          type: flow.trigger.type ?? "manual",
          events: flow.trigger.events ?? [],
          collections: flow.trigger.collections ?? [],
          cron: flow.trigger.cron,
          cronLabel: flow.trigger.cronLabel,
        } as unknown as AutomationFlow["trigger"],
        operations: flow.operations as unknown as AutomationFlow["operations"],
        createdAt: nowISODateString(),
        updatedAt: nowISODateString(),
        tenantId: effectiveTenantId as string,
      };

      const result = await service.executeFlow(tempFlow, {
        event: "entry:create",
        data: testPayload,
        timestamp: nowISODateString(),
        tenantId: effectiveTenantId,
      });
      return successResponse(event, result);
    }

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
    const body = await validateRequestBody(event, AutomationFlowInputSchema);
    // A POST always creates: the service generates the id, so a client-sent
    // `id` must not silently turn the create into an update.
    const { id: _ignoredCreateId, ...rest } = body;
    const saved = await service.saveFlow(rest as Partial<AutomationFlow>, effectiveTenantId);
    return successResponse(event, redactAutomationFlow(saved as AutomationFlow), 201);
  }

  if ((request.method === "DELETE" || request.method === "PATCH") && id) {
    const flow = await service.getFlow(id, effectiveTenantId);
    if (!flow) throw new AppError("Automation flow not found", 404);

    if (request.method === "DELETE") {
      await service.deleteFlow(id, effectiveTenantId);
      return successResponse(event, { success: true });
    }

    if (request.method === "PATCH") {
      const patch = await validateRequestBody(event, AutomationFlowInputSchema);
      // The URL owns the target id. Merge the patch onto the loaded flow so
      // unrelated fields survive, and apply the URL id last so a body id can
      // never redirect the write at another tenant flow.
      const { id: _ignoredBodyId, ...rest } = patch;
      const mergedOps =
        rest.operations !== undefined
          ? restoreRedactedAutomationSecrets(rest.operations, (flow as AutomationFlow).operations)
          : (flow as AutomationFlow).operations;
      const saved = await service.saveFlow(
        { ...flow, ...rest, operations: mergedOps, id } as Partial<AutomationFlow>,
        effectiveTenantId,
      );
      return successResponse(event, redactAutomationFlow(saved as AutomationFlow));
    }
  }

  throw new AppError(`Automation route not implemented`, 404);
}
