/**
 * @file src/services/workflow-service.ts
 * @description Service for managing Review Stage workflows (FSM).
 * Handles persistence and RBAC-gated state transitions.
 */

import type {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowTransition,
  WorkflowTransitionOption,
} from "@src/types/workflow-types";
import type { User, Role } from "@src/databases/auth/types";
import type { IDBAdapter, DatabaseId } from "@src/databases/db-interface";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { hasPermissionWithRoles, registerPermission } from "@src/databases/auth/permissions";
import { isAdmin } from "@src/databases/auth/constants";
import { eventBus } from "./automation/event-bus";
import { forgetWorkflowPresence, noteWorkflowPresence } from "./workflow-presence";
import { lazyModule } from "@utils/lazy-module";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

// Register workflow permission
registerPermission({
  _id: "workflow:transition" as DatabaseId,
  name: "Workflow Transition",
  action: "execute",
  type: "system",
  description: "Can execute content workflow transitions",
});

const getDbAdapter = async () => (await loadDbModule()).dbAdapter as IDBAdapter;

/** Single refusal site: keeps messages/codes uniform and the rule budget honest. */
function deny(message: string, status: number, code = "BAD_REQUEST"): never {
  throw new AppError(message, status, code);
}

/** Admins/super-admins keep an explicit override over gates and assignee locks. */
function isAdminActor(user: User): boolean {
  return isAdmin(user);
}

/**
 * SQL engines persist JSON columns as TEXT, so arrays come back as strings.
 * Normalise a value that may be an array, a JSON string (possibly nested) or junk.
 */
function toArray<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  let current = value;
  while (typeof current === "string" && current.trim()) {
    try {
      current = JSON.parse(current);
      if (Array.isArray(current)) return current as T[];
    } catch {
      break;
    }
  }
  return Array.isArray(current) ? (current as T[]) : [];
}

/** A transition may name one role or several (OR semantics). */
function requiredRoleIds(transition: WorkflowTransition): string[] {
  const raw = transition.requiredRole as unknown;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return list.map((value) => String(value).trim()).filter(Boolean);
}

function roleMatches(roles: Role[], roleId: string): boolean {
  return roles.some(
    (role) => String(role._id ?? "") === roleId || String(role.name ?? "") === roleId,
  );
}

/**
 * Workflow Service (Singleton)
 */
export class WorkflowService {
  private readonly DEFINITIONS_COLLECTION = "workflow_definitions";
  private readonly INSTANCES_COLLECTION = "workflow_instances";

  /**
   * Negative + positive cache for getWorkflowForCollection.
   * Most collections have no workflow — avoid a DB round-trip on every create.
   */
  private readonly _workflowByCollection = new Map<
    string,
    { value: WorkflowDefinition | null; exp: number }
  >();
  private static readonly WORKFLOW_CACHE_TTL_MS = 60_000;

  constructor() {}

  /** Invalidate cached workflow lookup after definition save/delete. */
  public invalidateWorkflowCache(_collectionId?: string, _tenantId?: string): void {
    // Full clear for now; scoped invalidation can use _collectionId/_tenantId later
    this._workflowByCollection.clear();
    forgetWorkflowPresence();
  }

  /**
   * Saves or updates a workflow definition.
   */
  public async saveWorkflow(
    definition: WorkflowDefinition,
    user: User,
    tenantId?: string,
  ): Promise<WorkflowDefinition> {
    const dbAdapter = await getDbAdapter();

    // Ensure only admins can manage workflows
    if (!user.isAdmin && user.role !== "admin" && user.role !== "super-admin") {
      deny("Only admins can manage workflows", 403, "FORBIDDEN");
    }

    // Validate Topology
    this.validateTopology(definition);

    const now = Date.now();
    // name is NOT NULL in SQL schemas — never insert without a non-empty name
    const safeName =
      (typeof definition.name === "string" && definition.name.trim()) ||
      definition.collectionId ||
      "Untitled Workflow";
    const generatedId = (definition._id || (definition as any).id || generateUUID()) as string;
    const toSave = {
      ...definition,
      _id: generatedId,
      id: generatedId,
      name: safeName,
      updatedAt: now,
      tenantId: (tenantId || definition.tenantId) as DatabaseId | undefined,
    };

    const existing = await dbAdapter.crud.findOne(
      this.DEFINITIONS_COLLECTION,
      { _id: generatedId } as any,
      { tenantId: tenantId as DatabaseId },
    );

    if (existing && existing.success && existing.data) {
      await dbAdapter.crud.update(
        this.DEFINITIONS_COLLECTION,
        generatedId as DatabaseId,
        toSave as any,
        { tenantId: tenantId as DatabaseId },
      );
    } else {
      toSave.createdAt = now;
      const result = await dbAdapter.crud.insert(this.DEFINITIONS_COLLECTION, toSave as any, {
        tenantId: tenantId as DatabaseId,
      });
      if (result.success && result.data) {
        const resId = String((result.data as any)._id || (result.data as any).id || generatedId);
        toSave._id = resId;
        (toSave as any).id = resId;
      }
    }

    this.invalidateWorkflowCache(toSave.collectionId, tenantId);
    logger.info(
      `Workflow saved for collection: ${toSave.collectionId} by user: ${user._id} (Tenant: ${tenantId || "global"})`,
    );
    return this.normalizeDefinition(toSave);
  }

  /**
   * Deletes a workflow definition.
   */
  public async deleteWorkflow(workflowId: string, user: User, tenantId?: string): Promise<void> {
    const dbAdapter = await getDbAdapter();
    if (!user.isAdmin && user.role !== "admin" && user.role !== "super-admin") {
      deny("Only admins can delete workflows", 403, "FORBIDDEN");
    }

    await dbAdapter.crud.delete(this.DEFINITIONS_COLLECTION, workflowId as DatabaseId, {
      tenantId: tenantId as DatabaseId,
    });
    this.invalidateWorkflowCache(undefined, tenantId);
    logger.info(`Workflow ${workflowId} deleted by user: ${user._id}`);
  }

  /**
   * Sync peek of the workflow cache. `undefined` = unknown (need a lookup),
   * `null` = confirmed no workflow, otherwise the cached definition.
   */
  public peekWorkflowCache(
    collectionId: string,
    tenantId?: string,
  ): WorkflowDefinition | null | undefined {
    const cacheKey = `${tenantId || "global"}:${collectionId}`;
    const cached = this._workflowByCollection.get(cacheKey);
    if (!cached || cached.exp <= Date.now()) return undefined;
    return cached.value;
  }

  public async getWorkflowForCollection(
    collectionId: string,
    tenantId?: string,
  ): Promise<WorkflowDefinition | null> {
    const cacheKey = `${tenantId || "global"}:${collectionId}`;
    const cached = this._workflowByCollection.get(cacheKey);
    if (cached && cached.exp > Date.now()) {
      return cached.value;
    }

    const dbAdapter = await getDbAdapter();
    try {
      // Tenant-scoped lookup (parity with save/delete). Single-tenant: undefined is fine.
      const workflows = await dbAdapter.crud.findMany<any>(
        this.DEFINITIONS_COLLECTION,
        { collectionId },
        { tenantId: tenantId as DatabaseId },
      );

      const items = workflows?.success && Array.isArray(workflows.data) ? workflows.data : [];

      if (!workflows?.success || items.length === 0) {
        logger.debug(
          `[WorkflowService] getWorkflowForCollection null for ${collectionId}: success=${workflows?.success}, count=${items.length}`,
        );
        this._workflowByCollection.set(cacheKey, {
          value: null,
          exp: Date.now() + WorkflowService.WORKFLOW_CACHE_TTL_MS,
        });
        noteWorkflowPresence(collectionId, tenantId, false);
        return null;
      }

      const normalized = this.normalizeDefinition(items[0]);
      this._workflowByCollection.set(cacheKey, {
        value: normalized,
        exp: Date.now() + WorkflowService.WORKFLOW_CACHE_TTL_MS,
      });
      noteWorkflowPresence(collectionId, tenantId, true);
      return normalized;
    } catch (err) {
      // If table doesn't exist yet, just assume no workflow
      if ((err as Error).message?.includes("no such table")) {
        this._workflowByCollection.set(cacheKey, {
          value: null,
          exp: Date.now() + WorkflowService.WORKFLOW_CACHE_TTL_MS,
        });
        noteWorkflowPresence(collectionId, tenantId, false);
        return null;
      }
      throw err;
    }
  }

  /** Ensure states/transitions are arrays after SQL TEXT/JSON round-trip. */
  private normalizeDefinition(raw: Record<string, unknown>): WorkflowDefinition {
    const id = String(raw?._id || raw?.id || "");
    return {
      ...raw,
      _id: id,
      id,
      name: String(raw?.name || raw?.collectionId || "Untitled Workflow"),
      // SQL engines store the flag as 0/1 (sqlite) or BOOLEAN — coerce both.
      gatePublication: raw?.gatePublication === true || raw?.gatePublication === 1,
      states: toArray(raw?.states),
      transitions: toArray(raw?.transitions),
    } as unknown as WorkflowDefinition;
  }

  /**
   * Ensure a stored instance is usable in code: `history` arrives as a JSON
   * string on SQL engines (the column is TEXT/JSONB/JSON, never a parsed array),
   * and a raw string made every `history.push()` throw a 500.
   */
  private normalizeInstance(raw: Record<string, unknown>): WorkflowInstance {
    const id = String(raw?._id || raw?.id || "");
    return {
      ...raw,
      _id: id,
      id,
      entryId: String(raw?.entryId ?? ""),
      collectionId: String(raw?.collectionId ?? ""),
      currentState: String(raw?.currentState ?? ""),
      assigneeId: raw?.assigneeId ? String(raw.assigneeId) : undefined,
      history: toArray(raw?.history),
    } as unknown as WorkflowInstance;
  }

  /**
   * Gets the current workflow instance for a specific entry.
   *
   * `collectionId` narrows the lookup (entry ids are only unique per
   * collection); older instances without the column are still matched by entry.
   * Multiple rows for one entry (historic double-enrolment) resolve to the newest.
   */
  public async getWorkflowInstance(
    entryId: string,
    tenantId?: string,
    collectionId?: string,
  ): Promise<WorkflowInstance | null> {
    const dbAdapter = await getDbAdapter();
    try {
      const filter: Record<string, unknown> = { entryId };
      if (collectionId) filter.collectionId = collectionId;
      const instances = await dbAdapter.crud.findMany<any>(this.INSTANCES_COLLECTION, filter, {
        tenantId: tenantId as DatabaseId,
      });
      if (!instances.success || !Array.isArray(instances.data) || instances.data.length === 0) {
        return null;
      }
      const rows = instances.data.map((row) => this.normalizeInstance(row));
      if (rows.length === 1) return rows[0];
      const lastActivity = (row: WorkflowInstance) => {
        const last = row.history[row.history.length - 1];
        return Number(last?.timestamp ?? 0);
      };
      rows.sort((a: WorkflowInstance, b: WorkflowInstance) => lastActivity(b) - lastActivity(a));
      return rows[0];
    } catch (err) {
      if ((err as Error).message.includes("no such table")) return null;
      throw err;
    }
  }

  /**
   * Transition options for the entry's CURRENT state, per actor.
   *
   * The UI must not offer a step the server will reject — each option carries
   * `allowed` plus the reason it is blocked (missing permission, required role,
   * someone else's assignment, unclaimed review step).
   */
  public getTransitionOptions(
    workflow: WorkflowDefinition,
    instance: WorkflowInstance | null,
    user: User,
    roles: Role[] = [],
  ): WorkflowTransitionOption[] {
    const actorIsAdmin = isAdminActor(user);
    const currentStateId = instance?.currentState ?? "";
    const currentStateDef = workflow.states.find((state) => state.id === currentStateId);
    const hasBasePerm = actorIsAdmin || hasPermissionWithRoles(user, "workflow:transition", roles);

    const lockReason = (() => {
      if (actorIsAdmin || !currentStateDef?.requiresAssignee) return null;
      if (!instance?.assigneeId)
        return "This review step has to be claimed before it can be advanced";
      if (String(instance.assigneeId) !== String(user._id)) {
        return "This entry is assigned to another reviewer";
      }
      return null;
    })();

    return workflow.transitions
      .filter((transition) => transition.from === currentStateId)
      .map((transition) => {
        let allowed = true;
        let reason: string | undefined;
        if (!actorIsAdmin) {
          if (!hasBasePerm) {
            allowed = false;
            reason = "You do not have the workflow:transition permission";
          } else if (lockReason) {
            allowed = false;
            reason = lockReason;
          } else {
            const needed = requiredRoleIds(transition);
            if (needed.length > 0 && !needed.some((roleId) => roleMatches(roles, roleId))) {
              allowed = false;
              reason = `Requires role: ${needed.join(" or ")}`;
            } else {
              // Same rule the transition path enforces: the actor who moved the
              // entry into the current step cannot sign it off in the next one.
              const targetIsFinal = workflow.states.find(
                (state) => state.id === transition.to,
              )?.isFinal;
              const previousActor = instance?.history?.[instance.history.length - 1]?.userId;
              if (targetIsFinal && previousActor && String(previousActor) === String(user._id)) {
                allowed = false;
                reason =
                  "You cannot approve content you moved into this step yourself; another reviewer has to sign it off";
              }
            }
          }
        }
        return {
          id: transition.id,
          from: transition.from,
          to: transition.to,
          label: transition.label,
          requiredRole: transition.requiredRole,
          requiresComment: this.transitionRequiresComment(workflow, transition),
          allowed,
          reason,
        } satisfies WorkflowTransitionOption;
      });
  }

  /**
   * True when a step returning content to an earlier state needs a written
   * reason: explicit `requireComment`, or a backward move (= rejection).
   */
  private transitionRequiresComment(
    workflow: WorkflowDefinition,
    transition: WorkflowTransition,
  ): boolean {
    if (transition.requireComment === true) return true;
    const order = (stateId: string) => workflow.states.findIndex((state) => state.id === stateId);
    const from = order(transition.from);
    const to = order(transition.to);
    return from >= 0 && to >= 0 && to < from;
  }

  /**
   * Triggers a stage transition for a content entry.
   *
   * `collectionId` (optional, recommended) enables starting the workflow for an
   * entry that has no instance yet: a call targeting the workflow's initial
   * state creates the instance instead of answering 404.
   */
  public async transition(
    entryId: string,
    targetStateId: string,
    user: User,
    roles: Role[],
    tenantId?: string,
    comment?: string,
    assigneeId?: string,
    collectionId?: string,
  ): Promise<WorkflowInstance> {
    const dbAdapter = await getDbAdapter();
    const actorIsAdmin = isAdminActor(user);

    // 1. Get current instance
    let instance = await this.getWorkflowInstance(entryId, tenantId, collectionId);

    // 2. Get workflow definition (either from instance or we must find it)
    let workflow: WorkflowDefinition | null = null;
    if (instance) {
      workflow = await this.getWorkflowForCollection(instance.collectionId, tenantId);
    } else {
      if (!collectionId) {
        deny(
          "Workflow instance not found for entry. Pass the collectionId to start the workflow.",
          404,
          "WORKFLOW_NOT_STARTED",
        );
      }
      workflow = await this.getWorkflowForCollection(collectionId, tenantId);
      if (!workflow) {
        deny("No workflow defined for this collection", 404, "NOT_FOUND");
      }

      const initialState =
        workflow.states.find((state) => state.isInitial)?.id || workflow.states[0]?.id;
      if (!initialState) {
        deny("Workflow has no initial state", 400, "INVALID_TRANSITION");
      }
      if (targetStateId !== initialState) {
        deny(
          `This entry is not enrolled yet. Start the workflow in "${workflow.states.find((s) => s.id === initialState)?.label ?? initialState}" first.`,
          400,
          "WORKFLOW_NOT_STARTED",
        );
      }
      if (!actorIsAdmin && !hasPermissionWithRoles(user, "workflow:transition", roles)) {
        deny("You do not have permission to start a workflow", 403, "FORBIDDEN");
      }

      // Starting IS the enrolment: create the instance, log it, return it.
      const started = (await this.initializeWorkflow(entryId, collectionId, tenantId))!;
      await auditLogService.logEvent({
        eventType: AuditEventType.WORKFLOW_TRANSITION,
        action: `Workflow started: ${initialState}`,
        actorId: user._id as DatabaseId,
        actorEmail: user.email,
        severity: "low",
        result: "success",
        details: {
          to: initialState,
          collectionId,
          entryId,
          assigneeId: assigneeId || "",
        },
        targetType: "workflow_instance",
        targetId: entryId as DatabaseId,
        tenantId: tenantId as DatabaseId,
      });
      eventBus.emit("workflow:transitioned", {
        tenantId: String(tenantId || "global"),
        collection: collectionId,
        entryId,
        user: { _id: user._id, email: user.email },
        data: { fromState: "", toState: initialState },
      });
      return started;
    }

    if (!workflow) {
      deny("No workflow defined for this collection", 404, "NOT_FOUND");
    }

    // 3. Find valid transition
    const transition = workflow.transitions.find(
      (t) => t.from === instance!.currentState && t.to === targetStateId,
    );
    if (!transition) {
      deny(
        `Invalid transition from ${instance.currentState} to ${targetStateId}`,
        400,
        "INVALID_TRANSITION",
      );
    }

    // 4. RBAC Check (Enterprise Grade) — admins/super-admins keep an explicit
    // override, mirroring the assignee-lock and publication-gate semantics.
    if (!actorIsAdmin) {
      // 1. Check if user has general permission to transition
      const hasBasePerm = hasPermissionWithRoles(user, "workflow:transition", roles);
      if (!hasBasePerm) {
        deny("You do not have permission to execute workflow transitions", 403, "FORBIDDEN");
      }

      // 2. Check for specific transition roles when configured (OR semantics)
      const requiredRoles = requiredRoleIds(transition);
      if (requiredRoles.length > 0 && !requiredRoles.some((roleId) => roleMatches(roles, roleId))) {
        deny(
          `This transition specifically requires the role: ${requiredRoles.join(" or ")}`,
          403,
          "FORBIDDEN",
        );
      }
    }
    const currentStateDef = workflow.states.find((s) => s.id === instance!.currentState);
    const targetStateDef = workflow.states.find((s) => s.id === targetStateId);

    // 4a. Rejections need a written reason (explicit flag or a backward move).
    if (this.transitionRequiresComment(workflow, transition) && !comment?.trim()) {
      deny(
        "Please add a reason for this step (it moves the entry back or is marked as requiring a note)",
        400,
        "COMMENT_REQUIRED",
      );
    }

    // 4b. Assignee lock: a review step must be claimed by a reviewer; only the
    // assignee (or an admin) may advance an assigned entry.
    if (currentStateDef?.requiresAssignee && !actorIsAdmin) {
      if (!instance!.assigneeId) {
        deny(
          `State "${currentStateDef.label}" must be claimed by a reviewer before it can be advanced`,
          403,
          "ASSIGNEE_REQUIRED",
        );
      }
      if (String(instance!.assigneeId) !== String(user._id)) {
        deny(
          `State "${currentStateDef.label}" is assigned to another reviewer`,
          403,
          "ASSIGNEE_ONLY",
        );
      }
    }

    // 4c. No self-approval: the actor who moved the entry into the current step
    // cannot sign it off in the next one (admins keep the explicit override).
    if (!actorIsAdmin && targetStateDef?.isFinal) {
      const previousActor = instance!.history[instance!.history.length - 1]?.userId;
      if (previousActor && String(previousActor) === String(user._id)) {
        deny(
          "You cannot approve content you moved into this step yourself; another reviewer has to sign it off",
          403,
          "SELF_APPROVAL",
        );
      }
    }

    // 4d. Assignment bookkeeping: set when entering a state (or pre-assign
    // explicitly), clear automatically when moving into a state that does not
    // require an assignee. Entering a review step unassigned is allowed — the
    // entry is then shown as "unclaimed" and can be claimed from the UI.
    if (assigneeId) {
      instance!.assigneeId = assigneeId;
    } else if (!targetStateDef?.requiresAssignee) {
      delete instance!.assigneeId;
    }

    // 5. Update state
    const oldState = instance!.currentState;
    instance!.currentState = targetStateId;
    instance!.history.push({
      fromState: oldState,
      toState: targetStateId,
      userId: user._id,
      timestamp: Date.now(),
      comment,
    });

    const updated = await dbAdapter.crud.update(
      this.INSTANCES_COLLECTION,
      instance._id as DatabaseId,
      // `undefined` keys are skipped by the SQL binders, so an explicit null is
      // the only way to clear a stale assignee lock.
      { ...(instance as any), assigneeId: instance!.assigneeId ?? null },
      { tenantId: tenantId as DatabaseId },
    );
    if (updated && "success" in updated && updated.success === false) {
      deny(
        `Workflow transition could not be stored: ${updated.error?.message ?? "unknown error"}`,
        500,
        "WORKFLOW_UPDATE_FAILED",
      );
    }

    // 6. Audit Log (Fixed API Mismatch)
    await auditLogService.logEvent({
      eventType: AuditEventType.WORKFLOW_TRANSITION,
      action: `Workflow transition: ${oldState} → ${targetStateId}`,
      actorId: user._id as DatabaseId,
      actorEmail: user.email,
      severity: "low",
      result: "success",
      details: {
        from: oldState,
        to: targetStateId,
        transitionId: transition.id,
        collectionId: instance!.collectionId,
        entryId,
        comment: comment || "",
        assigneeId: instance!.assigneeId || "",
      },
      targetType: "workflow_instance",
      targetId: entryId as DatabaseId,
      tenantId: tenantId as DatabaseId,
    });

    // 7. Side-effect hook: automation flows can react to workflow transitions
    // (webhook/email/set-field operations) without a dedicated action engine.
    eventBus.emit("workflow:transitioned", {
      tenantId: String(tenantId || "global"),
      collection: instance!.collectionId,
      entryId,
      user: { _id: user._id, email: user.email },
      data: { fromState: oldState, toState: targetStateId },
    });

    return instance!;
  }

  /**
   * Assigns (or reassigns) a reviewer to an entry's workflow instance.
   *
   * Authorized actors: admins/super-admins, the currently assigned reviewer
   * handing the entry over, or any user with `workflow:transition` CLAIMING an
   * unassigned review step (assigneeId === self). Assignment is the handshake
   * for `requiresAssignee` states; such entries can only be advanced by their
   * assignee.
   */
  public async assign(
    entryId: string,
    assigneeId: string,
    user: User,
    tenantId?: string,
    roles: Role[] = [],
  ): Promise<WorkflowInstance> {
    if (!assigneeId) {
      deny("assigneeId is required", 400, "ASSIGNEE_REQUIRED");
    }
    const instance = await this.getWorkflowInstance(entryId, tenantId);
    if (!instance) {
      deny(
        "Workflow instance not found for entry. It must be initialized first.",
        404,
        "NOT_FOUND",
      );
    }
    const isCurrentAssignee =
      Boolean(instance.assigneeId) && String(instance.assigneeId) === String(user._id);
    const isSelfClaim = !instance.assigneeId && String(assigneeId) === String(user._id);
    const canClaim = isSelfClaim && hasPermissionWithRoles(user, "workflow:transition", roles);
    if (!isAdminActor(user) && !isCurrentAssignee && !canClaim) {
      deny(
        "Only admins, the current assignee, or a reviewer claiming an unassigned step can assign a workflow entry",
        403,
        "FORBIDDEN",
      );
    }

    const previousAssignee = instance.assigneeId;
    instance.assigneeId = assigneeId;
    const dbAdapter = await getDbAdapter();
    await dbAdapter.crud.update(
      this.INSTANCES_COLLECTION,
      instance._id as DatabaseId,
      instance as any,
      { tenantId: tenantId as DatabaseId },
    );

    await auditLogService.logEvent({
      eventType: AuditEventType.WORKFLOW_TRANSITION,
      action: `Workflow assignment: ${previousAssignee || "unassigned"} → ${assigneeId}`,
      actorId: user._id as DatabaseId,
      actorEmail: user.email,
      severity: "low",
      result: "success",
      details: {
        collectionId: instance.collectionId,
        entryId,
        fromAssignee: previousAssignee || "",
        assigneeId,
      },
      targetType: "workflow_instance",
      targetId: entryId as DatabaseId,
      tenantId: tenantId as DatabaseId,
    });

    return instance;
  }

  /**
   * Publication gate ("approval before publish").
   *
   * When the collection's workflow has `gatePublication` enabled, entries may
   * only be written with status "publish" while their workflow instance is in
   * a FINAL state. Admins/super-admins keep an explicit override. Callers that
   * pass `system: true` (sync, imports) bypass the gate. Scheduled publish
   * runs as the scheduling user with `system: false` and is subject to this gate.
   *
   * @param entryId - existing entry (update path); omit for create-path checks
   *   (a brand-new entry has no instance yet and therefore cannot be published
   *   directly while the gate is on)
   */
  public async assertPublishAllowed(
    collectionId: string,
    tenantId: string | undefined,
    user: User,
    entryId?: string,
  ): Promise<void> {
    if (isAdminActor(user)) return;

    const workflow = await this.getWorkflowForCollection(collectionId, tenantId);
    if (!workflow || workflow.gatePublication !== true) return;

    if (!entryId) {
      deny(
        "Content in this collection must pass its review workflow before it can be published",
        403,
        "WORKFLOW_PUBLISH_GATE",
      );
    }

    const instance = await this.getWorkflowInstance(entryId, tenantId, collectionId);
    const stateId = instance?.currentState ?? "";
    const stateDef = workflow.states.find((s) => s.id === stateId);
    if (!instance) {
      // Entry predates the workflow (or was never enrolled): enroll it lazily so
      // reviewers can advance it instead of leaving the entry permanently stuck.
      const enrolled = await this.initializeWorkflow(entryId, workflow.collectionId, tenantId);
      deny(
        `Content was enrolled into the "${workflow.name}" workflow and must reach a final state before it can be published (current: ${
          enrolled?.currentState
            ? (workflow.states.find((s) => s.id === enrolled!.currentState)?.label ??
              enrolled!.currentState)
            : "none"
        })`,
        403,
        "WORKFLOW_PUBLISH_GATE",
      );
    }
    if (!stateDef?.isFinal) {
      deny(
        `Content cannot be published until its workflow reaches a final state (current: ${
          stateDef?.label ?? "unknown state"
        })`,
        403,
        "WORKFLOW_PUBLISH_GATE",
      );
    }
  }

  /**
   * Initializes a workflow for a new entry (idempotent — an existing instance
   * for the entry/collection is returned instead of inserting a duplicate).
   */
  public async initializeWorkflow(
    entryId: string,
    collectionId: string,
    tenantId?: string,
  ): Promise<WorkflowInstance | null> {
    const workflow = await this.getWorkflowForCollection(collectionId, tenantId);

    if (!workflow) return null;

    const initialState = workflow.states?.find((s) => s.isInitial)?.id || workflow.states?.[0]?.id;
    if (!initialState) {
      logger.warn(`No valid initial state found for workflow: ${collectionId}`);
      return null;
    }

    const existing = await this.getWorkflowInstance(entryId, tenantId, collectionId);
    if (existing) return existing;

    const dbAdapter = await getDbAdapter();
    const instance: WorkflowInstance = {
      entryId,
      collectionId,
      tenantId,
      currentState: initialState,
      history: [],
    };

    const result = await dbAdapter.crud.insert(this.INSTANCES_COLLECTION, instance as any, {
      tenantId: tenantId as DatabaseId,
    });
    if (result.success) {
      instance._id = result.data._id as string;
    }
    return instance;
  }

  /**
   * Initializes workflows for multiple entries in a single optimized operation.
   */
  public async bulkInitializeWorkflow(
    entryIds: string[],
    collectionId: string,
    tenantId?: string,
  ): Promise<void> {
    if (entryIds.length === 0) return;

    // 1. Fetch workflow once for the whole batch
    const workflow = await this.getWorkflowForCollection(collectionId, tenantId);
    if (!workflow || !workflow.states || workflow.states.length === 0) return;

    const initialState = workflow.states.find((s) => s.isInitial)?.id || workflow.states[0]?.id;
    if (!initialState) {
      if (workflow._id) {
        logger.warn(`No valid initial state found for workflow: ${collectionId}`);
      }
      return;
    }

    // 2. Prepare instances
    const instances = entryIds.map((entryId) => ({
      entryId,
      collectionId,
      tenantId,
      currentState: initialState,
      history: [],
    }));

    const dbAdapter = await getDbAdapter();

    // 3. Batch insert instances
    if (dbAdapter.batch?.bulkInsert) {
      await dbAdapter.batch.bulkInsert(this.INSTANCES_COLLECTION, instances as any[], {
        tenantId: tenantId as DatabaseId,
      });
    } else {
      // Fallback to sequential if batch not supported by adapter
      for (const instance of instances) {
        await dbAdapter.crud.insert(this.INSTANCES_COLLECTION, instance as any, {
          tenantId: tenantId as DatabaseId,
        });
      }
    }
  }

  /**
   * Validates FSM topology.
   */
  private validateTopology(def: WorkflowDefinition): void {
    const stateIds = new Set(def.states.map((s) => s.id));
    const initials = def.states.filter((s) => s.isInitial);
    const finals = def.states.filter((s) => s.isFinal);

    if (def.states.length === 0) deny("Workflow must have at least one state", 400);
    if (initials.length !== 1) deny("Exactly one initial state required", 400);
    if (finals.length < 1) deny("At least one final state required", 400);

    for (const t of def.transitions) {
      if (!stateIds.has(t.from)) deny(`Transition references unknown 'from' state: ${t.from}`, 400);
      if (!stateIds.has(t.to)) deny(`Transition references unknown 'to' state: ${t.to}`, 400);
    }
  }
}

export const workflowService = new WorkflowService();
