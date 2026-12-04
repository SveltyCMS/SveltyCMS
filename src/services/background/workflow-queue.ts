/**
 * @file src/services/background/workflow-queue.ts
 * @description Cold read-only workflow query, review-queue aggregation, and actor-enrichment helpers.
 *
 * Extracted from `workflow-service.ts` so the hot FSM (`transition`, `assign`,
 * `initializeWorkflow`, `getTransitionOptions`, `assertPublishAllowed`) stays
 * lean and focused while cold read-only queries live in a self-contained,
 * dependency-injected module with zero circular imports.
 *
 * Features:
 * - SQL/Mongo row normalization for workflow definitions and instances
 * - Read-only workflow definition and instance listings (tenant-scoped)
 * - Historic double-enrolment deduplication per `(collectionId, entryId)`
 * - Pending review queue aggregation (`queryPendingReviewQueue`)
 * - Entry title and author (`createdBy`) best-effort metadata resolution
 * - Distinct actor display-name enrichment (`resolveWorkflowActorNames`)
 */

import type {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowQueueItem,
  WorkflowTransitionOption,
} from "@src/types/workflow-types";
import type { Role, User } from "@src/databases/auth/types";
import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseId,
  IDBAdapter,
  QueryFilter,
} from "@src/databases/db-interface";
import { logger } from "@utils/logger";
import { parseJsonArrayField } from "@src/databases/core/relational-utils";
import { collectionTableName } from "@src/databases/core/collection-name";
import { versionKey } from "@utils/optimistic-lock";

/** Physical collection/table name for workflow definitions. */
export const WORKFLOW_DEFINITIONS_COLLECTION = "workflow_definitions";

/** Physical collection/table name for workflow instances. */
export const WORKFLOW_INSTANCES_COLLECTION = "workflow_instances";

/** Callback supplied by the FSM to evaluate allowed transitions for an actor. */
export type TransitionOptionsEvaluator = (
  workflow: WorkflowDefinition,
  instance: WorkflowInstance | null,
  user: User,
  roles: Role[],
  entryAuthorId?: string | null,
) => WorkflowTransitionOption[];

/** Input parameters for aggregating a caller's pending review queue. */
export interface PendingReviewQueueParams {
  dbAdapter: IDBAdapter;
  user: User;
  roles?: Role[];
  tenantId?: string;
  evaluateTransitionOptions: TransitionOptionsEvaluator;
}

/** Ensure states/transitions are arrays after SQL TEXT/JSON round-trip. */
export function normalizeWorkflowDefinition(raw: Record<string, unknown>): WorkflowDefinition {
  const id = String(raw?._id || raw?.id || "");
  return {
    ...raw,
    _id: id,
    id,
    name: String(raw?.name || raw?.collectionId || "Untitled Workflow"),
    // SQL engines store the flag as 0/1 (sqlite) or BOOLEAN — coerce both.
    gatePublication: raw?.gatePublication === true || raw?.gatePublication === 1,
    states: parseJsonArrayField(raw?.states),
    transitions: parseJsonArrayField(raw?.transitions),
  } as unknown as WorkflowDefinition;
}

/**
 * Ensure a stored instance is usable in code: `history` arrives as a JSON
 * string on SQL engines (the column is TEXT/JSONB/JSON, never a parsed array),
 * and a raw string made every `history.push()` throw a 500.
 */
export function normalizeWorkflowInstance(raw: Record<string, unknown>): WorkflowInstance {
  const id = String(raw?._id || raw?.id || "");
  return {
    ...raw,
    _id: id,
    id,
    entryId: String(raw?.entryId ?? ""),
    collectionId: String(raw?.collectionId ?? ""),
    currentState: String(raw?.currentState ?? ""),
    assigneeId: raw?.assigneeId ? String(raw.assigneeId) : undefined,
    history: parseJsonArrayField(raw?.history),
  } as unknown as WorkflowInstance;
}

/** Extract a non-empty string from a plain or localized (`{ en: "..." }`) field value. */
export function readLocalizedString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.en === "string" && rec.en.trim().length > 0) return rec.en.trim();
    for (const candidate of Object.values(rec)) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return null;
}

/** Resolve a human-readable entry title from a collection row (`title` | `name` | `slug` | fallback). */
export function extractEntryTitle(row: Record<string, unknown> | null, fallback: string): string {
  if (!row) return fallback;
  const nested =
    row.data && typeof row.data === "object" && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : null;
  for (const key of ["title", "name", "slug"] as const) {
    const direct = readLocalizedString(row[key]);
    if (direct) return direct;
    if (nested) {
      const fromData = readLocalizedString(nested[key]);
      if (fromData) return fromData;
    }
  }
  return fallback;
}

/** Compute the newest activity timestamp (ms) for a workflow instance row. */
export function instanceActivityTimestamp(row: WorkflowInstance): number {
  const updated = versionKey((row as unknown as { updatedAt?: unknown }).updatedAt);
  if (updated !== null) return updated;
  const last = row.history[row.history.length - 1];
  return Number(last?.timestamp ?? 0);
}

/**
 * Deduplicate historic double-enrolments per `(collectionId, entryId)`,
 * keeping the instance with the newest activity and enforcing tenant isolation.
 */
export function deduplicateLatestInstances(
  instances: WorkflowInstance[],
  tenantId?: string,
): WorkflowInstance[] {
  const latestByEntry = new Map<string, WorkflowInstance>();
  for (const instance of instances) {
    if (tenantId && instance.tenantId && String(instance.tenantId) !== String(tenantId)) continue;
    if (!instance.collectionId || !instance.entryId) continue;
    const key = `${instance.collectionId}:${instance.entryId}`;
    const existing = latestByEntry.get(key);
    if (!existing || instanceActivityTimestamp(instance) >= instanceActivityTimestamp(existing)) {
      latestByEntry.set(key, instance);
    }
  }
  return [...latestByEntry.values()];
}

/**
 * List all workflow definitions indexed by `collectionId`, bypassing the query
 * cache so review queues and repair sweeps never read stale topologies.
 */
export async function listWorkflowDefinitions(
  dbAdapter: IDBAdapter,
  tenantId?: string,
): Promise<Map<string, WorkflowDefinition>> {
  const definitions = new Map<string, WorkflowDefinition>();
  try {
    const listedDefinitions = await dbAdapter.crud.findMany<BaseEntity>(
      WORKFLOW_DEFINITIONS_COLLECTION,
      {} as QueryFilter<BaseEntity>,
      { tenantId: tenantId as DatabaseId, bypassCache: true, limit: 5000 },
    );
    if (listedDefinitions?.success && Array.isArray(listedDefinitions.data)) {
      for (const row of listedDefinitions.data) {
        const def = normalizeWorkflowDefinition(row as unknown as Record<string, unknown>);
        if (tenantId && def.tenantId && String(def.tenantId) !== String(tenantId)) continue;
        if (def.collectionId) definitions.set(def.collectionId, def);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("no such table")) return definitions;
    throw err;
  }
  return definitions;
}

/**
 * Enrolled instances of a collection (or all when `filter` is empty), read
 * past the query cache so queue reads and repair passes never see stale rows.
 */
export async function listWorkflowInstances(
  dbAdapter: IDBAdapter,
  filter: Record<string, unknown>,
  tenantId?: string,
): Promise<WorkflowInstance[]> {
  try {
    const listed = await dbAdapter.crud.findMany<BaseEntity>(
      WORKFLOW_INSTANCES_COLLECTION,
      filter as QueryFilter<BaseEntity>,
      {
        tenantId: tenantId as DatabaseId,
        bypassCache: true,
      },
    );
    if (!listed?.success || !Array.isArray(listed.data)) return [];
    return listed.data.map((row) =>
      normalizeWorkflowInstance(row as unknown as Record<string, unknown>),
    );
  } catch (err) {
    // Workflow tables missing on a fresh install: nothing enrolled yet.
    if (err instanceof Error && err.message.includes("no such table")) return [];
    throw err;
  }
}

/**
 * Fetch the newest workflow instance for a specific entry.
 *
 * `collectionId` narrows the lookup (entry ids are only unique per collection);
 * older instances without the column are still matched by entry. Multiple rows
 * for one entry (historic double-enrolment) resolve to the newest history entry.
 */
export async function findLatestWorkflowInstance(
  dbAdapter: IDBAdapter,
  entryId: string,
  tenantId?: string,
  collectionId?: string,
  options?: { bypassCache?: boolean },
): Promise<WorkflowInstance | null> {
  try {
    const filter: Record<string, unknown> = { entryId };
    if (collectionId) filter.collectionId = collectionId;
    const instances = await dbAdapter.crud.findMany<BaseEntity>(
      WORKFLOW_INSTANCES_COLLECTION,
      filter as QueryFilter<BaseEntity>,
      {
        tenantId: tenantId as DatabaseId,
        // A CAS retry must never decide on a cached row.
        ...(options?.bypassCache ? { bypassCache: true } : {}),
      },
    );
    if (!instances.success || !Array.isArray(instances.data) || instances.data.length === 0) {
      return null;
    }
    const rows = instances.data.map((row) =>
      normalizeWorkflowInstance(row as unknown as Record<string, unknown>),
    );
    if (rows.length === 1) return rows[0];
    const lastActivity = (row: WorkflowInstance): number => {
      const last = row.history[row.history.length - 1];
      return Number(last?.timestamp ?? 0);
    };
    rows.sort((a, b) => lastActivity(b) - lastActivity(a));
    return rows[0];
  } catch (err) {
    if (err instanceof Error && err.message.includes("no such table")) return null;
    throw err;
  }
}

/**
 * Load a collection row best-effort (fails open to `null` when the collection
 * table is absent, e.g. unit-test stubs).
 */
export async function loadWorkflowEntryRow(
  dbAdapter: IDBAdapter,
  collectionId: string,
  entryId: string,
  tenantId?: string,
): Promise<Record<string, unknown> | null> {
  if (!collectionId || !entryId) return null;
  try {
    const collectionName = collectionTableName(collectionId);
    const result = await dbAdapter.crud.findOne(
      collectionName,
      { _id: entryId as DatabaseId } as QueryFilter<BaseEntity>,
      { tenantId: tenantId as DatabaseId },
    );
    if (result?.success && result.data && typeof result.data === "object") {
      return result.data as unknown as Record<string, unknown>;
    }
  } catch (error) {
    logger.debug("[Workflow] Could not load entry row:", error);
  }
  return null;
}

/**
 * Look up the content entry's `createdBy` so an author cannot approve their
 * own content even if a colleague moved it into review. Fails open (returns
 * null) when the collection table is unavailable.
 */
export async function resolveWorkflowEntryAuthorId(
  dbAdapter: IDBAdapter,
  collectionId: string,
  entryId: string,
  tenantId?: string,
): Promise<string | null> {
  const row = await loadWorkflowEntryRow(dbAdapter, collectionId, entryId, tenantId);
  const createdBy = row?.createdBy;
  return createdBy ? String(createdBy) : null;
}

/**
 * Resolve display names (`username || email || id`) for every distinct user
 * referenced in `instance.history` and `instance.assigneeId` (A10).
 */
export async function resolveWorkflowActorNames(
  dbAdapter: IDBAdapter,
  instance: WorkflowInstance,
  tenantId?: string,
): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const entry of instance.history ?? []) {
    if (entry.userId) ids.add(String(entry.userId));
  }
  if (instance.assigneeId) ids.add(String(instance.assigneeId));
  if (ids.size === 0) return {};

  const names: Record<string, string> = {};
  if (typeof dbAdapter?.auth?.getUserById !== "function") {
    for (const id of ids) names[id] = id;
    return names;
  }

  const queryOptions: BaseQueryOptions | undefined = tenantId
    ? { tenantId: tenantId as DatabaseId }
    : undefined;

  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const res = await dbAdapter.auth.getUserById(id as DatabaseId, queryOptions);
        const user = res && res.success ? res.data : null;
        const username = typeof user?.username === "string" ? user.username.trim() : "";
        const email = typeof user?.email === "string" ? user.email.trim() : "";
        names[id] = username || email || id;
      } catch (err) {
        logger.debug(`[Workflow] Could not resolve actor name for ${id}:`, err);
        names[id] = id;
      }
    }),
  );

  return names;
}

/**
 * Return all enrolled non-final workflow instances in `tenantId` where the
 * caller has at least one `allowed: true` transition (A9 review queue).
 */
export async function queryPendingReviewQueue(
  params: PendingReviewQueueParams,
): Promise<WorkflowQueueItem[]> {
  const { dbAdapter, user, roles = [], tenantId, evaluateTransitionOptions } = params;
  const definitions = await listWorkflowDefinitions(dbAdapter, tenantId);
  if (definitions.size === 0) return [];

  const allInstances = await listWorkflowInstances(dbAdapter, {}, tenantId);
  const latestInstances = deduplicateLatestInstances(allInstances, tenantId);

  const items: WorkflowQueueItem[] = [];
  for (const instance of latestInstances) {
    const workflow = definitions.get(instance.collectionId);
    if (!workflow) continue;
    const stateDef = workflow.states.find((state) => state.id === instance.currentState);
    if (!stateDef || stateDef.isFinal) continue;

    // Cheap pre-filter before touching collection tables: authorId can only restrict, never allow.
    // When a review stage requires an assignee and is currently unclaimed, evaluate whether
    // this actor could act after self-claiming — otherwise unclaimed items vanish from every
    // reviewer's queue until someone already claimed them. Claimed items keep their real lock.
    const candidateInstance =
      stateDef.requiresAssignee && !instance.assigneeId
        ? { ...instance, assigneeId: String(user._id) }
        : instance;
    const preliminary = evaluateTransitionOptions(workflow, candidateInstance, user, roles);
    if (!preliminary.some((option) => option.allowed)) continue;

    const row = await loadWorkflowEntryRow(
      dbAdapter,
      instance.collectionId,
      instance.entryId,
      tenantId,
    );
    const entryAuthorId = row?.createdBy ? String(row.createdBy) : null;
    if (entryAuthorId) {
      const verified = evaluateTransitionOptions(
        workflow,
        candidateInstance,
        user,
        roles,
        entryAuthorId,
      );
      if (!verified.some((option) => option.allowed)) continue;
    }

    const entryTitle = extractEntryTitle(row, instance.entryId);
    const updatedAt = instanceActivityTimestamp(instance);
    const editUrl = `/en/collection/${instance.collectionId}?edit=${encodeURIComponent(instance.entryId)}`;

    items.push({
      entryId: instance.entryId,
      collectionId: instance.collectionId,
      entryTitle,
      currentState: instance.currentState,
      stateLabel: stateDef.label || instance.currentState,
      ...(instance.assigneeId ? { assigneeId: instance.assigneeId } : {}),
      updatedAt,
      editUrl,
    });
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}
