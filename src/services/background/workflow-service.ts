/**
 * @file src/services/workflow-service.ts
 * @description Service for managing Review Stage workflows (FSM).
 * Handles persistence and RBAC-gated state transitions.
 */

import type {
  WorkflowDefinition,
  WorkflowHistoryEntry,
  WorkflowInstance,
  WorkflowQueueItem,
  WorkflowState,
  WorkflowTransition,
  WorkflowTransitionOption,
} from "@src/types/workflow-types";
import type { User, Role } from "@src/databases/auth/types";
import type {
  IDBAdapter,
  DatabaseId,
  QueryFilter,
  BaseEntity,
  BaseQueryOptions,
  ContentDraft,
} from "@src/databases/db-interface";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { generateUUID } from "@utils/native-utils";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { hasPermissionWithRoles, registerPermission } from "@src/databases/auth/permissions";
import { isAdmin } from "@src/databases/auth/constants";
import { eventBus } from "./automation/event-bus";
import { forgetWorkflowPresence, noteWorkflowPresence } from "./workflow-presence";
import { deliver } from "@src/services/messaging/deliver";
import { lazyModule } from "@utils/lazy-module";
import { parseJsonArrayField } from "@src/databases/core/relational-utils";
import { collectionTableName } from "@src/databases/core/collection-name";
import { versionKey } from "@utils/optimistic-lock";
import {
  WORKFLOW_NEEDS_MIGRATION,
  migrationHistoryEntry,
  migrationOrigin,
  planDefinitionMigration,
  planInstanceStateMigration,
} from "./workflow-migration";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
const loadCacheService = /* @__PURE__ */ lazyModule(() =>
  import("@src/databases/cache/cache-service").then((m) => m.cacheService),
);
const loadResponseCache = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/cache/response-cache").then((m) => m.responseCache),
);
const loadRequestCache = /* @__PURE__ */ lazyModule(
  () => import("@src/services/sdk/namespaces/collections/request-cache"),
);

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
function deny(message: string, status: number, code = "BAD_REQUEST", details?: unknown): never {
  throw new AppError(message, status, code, details);
}

/** Attempts one transition may make before a lost race is reported as 409. */
const TRANSITION_MAX_ATTEMPTS = 3;

/** Sentinel for a row that exposes no version column value. */
const CAS_NO_VERSION = Symbol("no-version");

/**
 * CAS filter candidates for one loaded row version.
 *
 * A `Date` binds on Drizzle (`timestamp` columns) and Mongoose; the raw value
 * covers adapters that hand the stored version back as an ISO string
 * (PostgreSQL, Mongo `nowISODateString`). Both denote the version the decision
 * was read from, so neither candidate can mask a real change.
 */
function casVersionCandidates(instance: WorkflowInstance): unknown[] {
  const version = (instance as unknown as { updatedAt?: unknown }).updatedAt;
  const ms = versionKey(version);
  if (ms === null) return [CAS_NO_VERSION];
  return [new Date(ms), version];
}

/** Admins/super-admins keep an explicit override over gates and assignee locks. */
function isAdminActor(user: User): boolean {
  return isAdmin(user);
}

/** One entry the migration pass moved, flagged or skipped. */
export interface WorkflowMigrationDetail {
  entryId: string;
  collectionId: string;
  fromState: string;
  toState: string;
  /** `id`/`label` for a mapping, the {@link MigrationReason} for a flag. */
  reason: string;
}

/**
 * What a definition write did to the entries already enrolled in it.
 * Attached to the returned definition (`migration`) so the API answers with the
 * counts instead of leaving the admin to guess.
 */
export interface DefinitionMigrationReport {
  collectionId: string;
  scanned: number;
  unchanged: number;
  migrated: number;
  flagged: number;
  /** Already at the reserved stage and still without a matching stage. */
  alreadyFlagged: number;
  /** Lost a CAS race; the entry moved while the pass was running. */
  conflicts: number;
  details: WorkflowMigrationDetail[];
}

export interface WorkflowRepairOptions {
  tenantId?: string;
  /** Default `true`: report only. `--apply` on the CLI passes `false`. */
  dryRun?: boolean;
  /** Delete instances whose collection has no definition left. */
  purgeOrphans?: boolean;
  /** Trail author for the repair writes. */
  actorId?: string;
}

/** Counts printed by `scripts/repair-workflow-instances.ts`. */
export interface WorkflowRepairReport {
  dryRun: boolean;
  scanned: number;
  unchanged: number;
  repaired: number;
  flagged: number;
  alreadyFlagged: number;
  orphans: number;
  purged: number;
  conflicts: number;
  details: WorkflowMigrationDetail[];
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
 * Narrow a role array (which may be the full tenant catalog from `locals.roles`)
 * to the roles the caller actually holds (`user.role`, `user.roleIds`, `user.roles`).
 * Prevents a caller holding `editor` from matching `requiredRole: ["reviewer"]`
 * simply because `"reviewer"` exists in the tenant role table.
 */
function callerRolesFor(user: User, roles: Role[]): Role[] {
  if (!Array.isArray(roles) || roles.length === 0) return [];
  const withRoles = user as User & { roles?: Array<{ _id?: unknown; name?: unknown }> };
  const ids = new Set<string>();
  for (const roleId of Array.isArray(user.roleIds) ? user.roleIds : []) {
    ids.add(String(roleId));
  }
  for (const held of Array.isArray(withRoles.roles) ? withRoles.roles : []) {
    if (held?._id !== undefined) ids.add(String(held._id));
  }
  const names = new Set<string>();
  const primary = typeof user.role === "string" ? user.role.trim().toLowerCase() : "";
  if (primary) names.add(primary);
  if (ids.size === 0 && names.size === 0) return [];
  return roles.filter((role) => {
    const roleId = role?._id !== undefined ? String(role._id) : "";
    if (roleId !== "" && ids.has(roleId)) return true;
    const name = typeof role?.name === "string" ? role.name.trim().toLowerCase() : "";
    if (name !== "" && names.has(name)) return true;
    return roleId !== "" && names.has(roleId.toLowerCase());
  });
}

function hasWorkflowTransitionPerm(user: User, actorRoles: Role[]): boolean {
  if (hasPermissionWithRoles(user, "workflow:transition", actorRoles)) return true;
  const primary = String(user.role ?? "");
  return actorRoles.some((role) => {
    const roleId = String(role._id ?? "");
    if (roleId === "" || roleId === primary) return false;
    return hasPermissionWithRoles({ ...user, role: roleId }, "workflow:transition", [role]);
  });
}

/** Keys on a staged draft payload that must never overwrite live system metadata. */
const PROTECTED_DRAFT_PROMOTE_KEYS = new Set([
  "_id",
  "id",
  "tenantId",
  "createdAt",
  "createdBy",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "status",
  "__draft",
]);

function readLocalizedString(value: unknown): string | null {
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
function extractEntryTitle(row: Record<string, unknown> | null, fallback: string): string {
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

/** Extract safe content fields from a staged `content_drafts` row for promotion on final approval. */
function extractStagedDraftFields(draft: ContentDraft | null): Record<string, unknown> | null {
  if (!draft || draft.status === "archived") return null;
  let raw: unknown = draft.data;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      logger.debug("[Workflow] Could not parse staged draft JSON payload:", err);
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const marker = record.__draft as { kind?: unknown } | undefined;
  if (marker?.kind === "new") return null;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!PROTECTED_DRAFT_PROMOTE_KEYS.has(key)) {
      fields[key] = value;
    }
  }
  return fields;
}

/**
 * Workflow Service (Singleton)
 */
export class WorkflowService {
  private readonly DEFINITIONS_COLLECTION = "workflow_definitions";
  private readonly INSTANCES_COLLECTION = "workflow_instances";
  private readonly DRAFTS_COLLECTION = "content_drafts";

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
   *
   * An update also migrates the entries already enrolled in the collection: the
   * returned definition carries a `migration` report with the counts.
   */
  public async saveWorkflow(
    definition: WorkflowDefinition,
    user: User,
    tenantId?: string,
  ): Promise<WorkflowDefinition & { migration?: DefinitionMigrationReport | null }> {
    const dbAdapter = await getDbAdapter();

    // Ensure only admins can manage workflows
    if (!user.isAdmin && user.role !== "admin" && user.role !== "super-admin") {
      deny("Only admins can manage workflows", 403, "FORBIDDEN");
    }

    // Validate Topology
    this.validateTopology(definition);
    // An unpassable step must be rejected here, not discovered by a reviewer.
    await this.assertRequiredRolesExist(definition, tenantId);

    const now = Date.now();
    // name is NOT NULL in SQL schemas — never insert without a non-empty name
    const safeName =
      (typeof definition.name === "string" && definition.name.trim()) ||
      definition.collectionId ||
      "Untitled Workflow";
    const generatedId = (definition._id || (definition as any).id || generateUUID()) as string;
    // The review gate is a property of the definition, not a schema default: the
    // column keeps its `false` default so an existing install publishes exactly as
    // it did, and a client that omits the field leaves the stored value untouched
    // (an `undefined` key is never written). Only an explicit truthy value arms it;
    // the "true"/1 spellings of form-encoded callers are coerced, because the
    // sqlite/mariadb/postgres columns are boolean and must not receive a string.
    const armedGate =
      definition.gatePublication === true ||
      (definition.gatePublication as unknown) === 1 ||
      (definition.gatePublication as unknown) === "true";
    const toSave = {
      ...definition,
      ...(definition.gatePublication === undefined ? {} : { gatePublication: armedGate }),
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
    const previousDefinition =
      existing && existing.success && existing.data
        ? this.normalizeDefinition(existing.data as unknown as Record<string, unknown>)
        : null;

    if (previousDefinition) {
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

    const saved = this.normalizeDefinition(toSave);
    // A definition edit must never strand the entries it already governs: map
    // them onto the stored definition now, or mark them explicitly. Runs on
    // create too — a definition re-created after a delete has no `previous`, yet
    // older instances of the collection may still point at stages it dropped.
    let migration: DefinitionMigrationReport | null = null;
    try {
      migration = await this.migrateEnrolledInstances(
        previousDefinition,
        saved,
        tenantId,
        String(user._id),
      );
    } catch (err) {
      // The definition IS stored at this point; a failed pass must not turn the
      // save into an error. The repair entry point sweeps the same rows
      // idempotently, so nothing is lost — only reported.
      logger.error(
        `[WorkflowService] instance migration after definition save failed for ${saved.collectionId}: ${(err as Error).message}`,
      );
    }

    logger.info(
      `Workflow saved for collection: ${toSave.collectionId} by user: ${user._id} (Tenant: ${tenantId || "global"})` +
        (migration
          ? ` | instances: scanned=${migration.scanned} migrated=${migration.migrated} flagged=${migration.flagged} unchanged=${migration.unchanged}`
          : ""),
    );
    return migration ? { ...saved, migration } : saved;
  }

  /**
   * Map every enrolled instance of one collection onto a definition change.
   *
   * Writes go through the same CAS as a transition (state + trail in one
   * statement, gated on the version/state the row was read in), so a reviewer
   * moving an entry while the admin saves the definition cannot lose that move.
   */
  public async migrateEnrolledInstances(
    previous: WorkflowDefinition | null,
    next: WorkflowDefinition,
    tenantId: string | undefined,
    actorId: string,
  ): Promise<DefinitionMigrationReport> {
    const report: DefinitionMigrationReport = {
      collectionId: next.collectionId,
      scanned: 0,
      unchanged: 0,
      migrated: 0,
      flagged: 0,
      alreadyFlagged: 0,
      conflicts: 0,
      details: [],
    };
    const instances = await this.listInstances({ collectionId: next.collectionId }, tenantId);
    for (const { instance, plan } of planDefinitionMigration(instances, previous, next)) {
      report.scanned += 1;
      if (plan.kind === "unchanged") {
        report.unchanged += 1;
        continue;
      }
      if (plan.kind === "needs-migration" && instance.currentState === WORKFLOW_NEEDS_MIGRATION) {
        report.alreadyFlagged += 1;
        continue;
      }
      const target = plan.kind === "mapped" ? plan.toState : WORKFLOW_NEEDS_MIGRATION;
      const history = [...instance.history, migrationHistoryEntry(plan, actorId, Date.now())];
      const won = await this.casInstanceWrite(
        instance,
        instance.currentState,
        {
          currentState: target,
          history,
          // A flagged entry has no stage to be locked in.
          ...(target === WORKFLOW_NEEDS_MIGRATION ? { assigneeId: null } : {}),
        },
        instance.tenantId ?? tenantId,
      );
      if (!won) {
        report.conflicts += 1;
        continue;
      }
      if (plan.kind === "mapped") report.migrated += 1;
      else report.flagged += 1;
      report.details.push({
        entryId: instance.entryId,
        collectionId: instance.collectionId,
        fromState: instance.currentState,
        toState: target,
        reason: plan.kind === "mapped" ? plan.via : plan.reason,
      });
    }

    if (report.migrated > 0 || report.flagged > 0) {
      await auditLogService.logEvent({
        eventType: AuditEventType.WORKFLOW_TRANSITION,
        action: `Workflow definition change migrated instances: ${report.migrated} mapped, ${report.flagged} flagged`,
        actorId: actorId as DatabaseId,
        actorEmail: "",
        severity: report.flagged > 0 ? "medium" : "low",
        result: "success",
        details: {
          collectionId: next.collectionId,
          scanned: report.scanned,
          migrated: report.migrated,
          flagged: report.flagged,
          alreadyFlagged: report.alreadyFlagged,
          conflicts: report.conflicts,
        },
        targetType: "workflow_definition",
        targetId: String(next._id ?? next.collectionId) as DatabaseId,
        tenantId: tenantId as DatabaseId,
      });
    }
    return report;
  }

  /**
   * Deletes a workflow definition.
   *
   * Refuses (409 `WORKFLOW_HAS_ENROLLED_INSTANCES`) while entries are still
   * enrolled: deleting the definition would drop the publish gate those entries
   * are judged by, turning "needs review" into "publishable" for an admin
   * mistake. `force: true` (CLI/API `?force=true`) deletes anyway and moves the
   * affected instances to the explicit `needs_migration` stage, keeping their
   * trail; `scripts/repair-workflow-instances.ts` lists (and optionally purges)
   * them from there.
   */
  public async deleteWorkflow(
    workflowId: string,
    user: User,
    tenantId?: string,
    options?: { force?: boolean },
  ): Promise<{ flagged: number; enrolled: number }> {
    const dbAdapter = await getDbAdapter();
    if (!user.isAdmin && user.role !== "admin" && user.role !== "super-admin") {
      deny("Only admins can delete workflows", 403, "FORBIDDEN");
    }

    const existing = await dbAdapter.crud.findOne(
      this.DEFINITIONS_COLLECTION,
      { _id: workflowId } as QueryFilter<BaseEntity>,
      { tenantId: tenantId as DatabaseId },
    );
    const definition =
      existing && existing.success && existing.data
        ? this.normalizeDefinition(existing.data as unknown as Record<string, unknown>)
        : null;

    let enrolled = 0;
    if (definition?.collectionId) {
      const counted = await dbAdapter.crud.count(
        this.INSTANCES_COLLECTION,
        { collectionId: definition.collectionId } as QueryFilter<BaseEntity>,
        { tenantId: tenantId as DatabaseId, mode: "exact" },
      );
      enrolled = counted?.success ? Number(counted.data ?? 0) : 0;
    }

    if (enrolled > 0 && options?.force !== true) {
      deny(
        `The workflow "${definition?.name ?? workflowId}" still governs ${enrolled} enrolled ${
          enrolled === 1 ? "entry" : "entries"
        }. Move them to a final stage first, or repeat the delete with force to mark them for migration.`,
        409,
        "WORKFLOW_HAS_ENROLLED_INSTANCES",
        { workflowId, collectionId: definition?.collectionId, enrolled },
      );
    }

    await dbAdapter.crud.delete(this.DEFINITIONS_COLLECTION, workflowId as DatabaseId, {
      tenantId: tenantId as DatabaseId,
    });
    this.invalidateWorkflowCache(undefined, tenantId);

    let flagged = 0;
    if (enrolled > 0 && definition) {
      flagged = await this.flagOrphanedInstances(
        definition.collectionId,
        tenantId,
        String(user._id),
      );
    }
    logger.info(
      `Workflow ${workflowId} deleted by user: ${user._id} (enrolled=${enrolled}, flagged=${flagged})`,
    );
    return { enrolled, flagged };
  }

  /**
   * Move the instances of a deleted definition to the explicit
   * `needs_migration` stage (trail preserved, assignee lock dropped).
   */
  private async flagOrphanedInstances(
    collectionId: string,
    tenantId: string | undefined,
    actorId: string,
  ): Promise<number> {
    let flagged = 0;
    const instances = await this.listInstances({ collectionId }, tenantId);
    for (const instance of instances) {
      if (instance.currentState === WORKFLOW_NEEDS_MIGRATION) continue;
      const history = [
        ...instance.history,
        {
          fromState: instance.currentState,
          toState: WORKFLOW_NEEDS_MIGRATION,
          userId: actorId,
          timestamp: Date.now(),
          comment: "workflow definition deleted: entry kept its trail and was marked for migration",
        },
      ];
      const won = await this.casInstanceWrite(
        instance,
        instance.currentState,
        { currentState: WORKFLOW_NEEDS_MIGRATION, history, assigneeId: null },
        instance.tenantId ?? tenantId,
      );
      if (won) flagged += 1;
    }
    return flagged;
  }

  /**
   * Enrolled instances of a collection (or all when `filter` is empty), read
   * past the query cache so a repair pass never sees a stale row.
   */
  private async listInstances(
    filter: Record<string, unknown>,
    tenantId?: string,
  ): Promise<WorkflowInstance[]> {
    const dbAdapter = await getDbAdapter();
    try {
      const listed = await dbAdapter.crud.findMany<any>(this.INSTANCES_COLLECTION, filter as any, {
        tenantId: tenantId as DatabaseId,
        bypassCache: true,
      });
      if (!listed?.success || !Array.isArray(listed.data)) return [];
      return listed.data.map((row) => this.normalizeInstance(row));
    } catch (err) {
      // Workflow tables missing on a fresh install: nothing enrolled yet.
      if ((err as Error).message?.includes("no such table")) return [];
      throw err;
    }
  }

  /**
   * Idempotent repair sweep: list and repair instances that a definition change
   * left without a valid stage.
   *
   * Maps by stage id only — the previous definition is gone, so a removed stage
   * cannot be resolved by label; such rows get the explicit
   * {@link WORKFLOW_NEEDS_MIGRATION} marker (trail preserved) and the admin
   * re-enrols them from the entry UI. Defaults to dry-run: callers must pass
   * `dryRun: false` explicitly to write.
   */
  public async repairStrandedInstances(
    options: WorkflowRepairOptions = {},
  ): Promise<WorkflowRepairReport> {
    const dryRun = options.dryRun !== false;
    const tenantId = options.tenantId;
    const actorId = options.actorId ?? "system:workflow-repair";
    const dbAdapter = await getDbAdapter();
    const report: WorkflowRepairReport = {
      dryRun,
      scanned: 0,
      unchanged: 0,
      repaired: 0,
      flagged: 0,
      alreadyFlagged: 0,
      orphans: 0,
      purged: 0,
      conflicts: 0,
      details: [],
    };

    const definitions = new Map<string, WorkflowDefinition>();
    const listedDefinitions = await dbAdapter.crud.findMany<any>(
      this.DEFINITIONS_COLLECTION,
      {},
      { tenantId: tenantId as DatabaseId, bypassCache: true, limit: 5000 },
    );
    if (listedDefinitions?.success && Array.isArray(listedDefinitions.data)) {
      for (const row of listedDefinitions.data) {
        const definition = this.normalizeDefinition(row);
        if (definition.collectionId) definitions.set(definition.collectionId, definition);
      }
    }

    const instances = await this.listInstances({}, tenantId);
    for (const instance of instances) {
      report.scanned += 1;
      const definition = definitions.get(instance.collectionId);
      if (!definition) {
        report.orphans += 1;
        report.details.push({
          entryId: instance.entryId,
          collectionId: instance.collectionId,
          fromState: instance.currentState,
          toState: "(no definition)",
          reason: "orphan",
        });
        if (options.purgeOrphans && !dryRun && instance._id) {
          const removed = await dbAdapter.crud.delete(
            this.INSTANCES_COLLECTION,
            instance._id as DatabaseId,
            { tenantId: (instance.tenantId ?? tenantId) as DatabaseId },
          );
          if (!removed || removed.success !== false) report.purged += 1;
        }
        continue;
      }

      const plan = planInstanceStateMigration({
        currentState: instance.currentState,
        originState: migrationOrigin(instance),
        previous: null,
        next: definition,
      });
      if (plan.kind === "unchanged") {
        report.unchanged += 1;
        continue;
      }
      if (plan.kind === "needs-migration" && instance.currentState === WORKFLOW_NEEDS_MIGRATION) {
        report.alreadyFlagged += 1;
        continue;
      }
      const target = plan.kind === "mapped" ? plan.toState : WORKFLOW_NEEDS_MIGRATION;
      report.details.push({
        entryId: instance.entryId,
        collectionId: instance.collectionId,
        fromState: instance.currentState,
        toState: target,
        reason: plan.kind === "mapped" ? plan.via : plan.reason,
      });
      if (plan.kind === "mapped") report.repaired += 1;
      else report.flagged += 1;
      if (dryRun) continue;

      const history = [...instance.history, migrationHistoryEntry(plan, actorId, Date.now())];
      const won = await this.casInstanceWrite(
        instance,
        instance.currentState,
        {
          currentState: target,
          history,
          ...(target === WORKFLOW_NEEDS_MIGRATION ? { assigneeId: null } : {}),
        },
        instance.tenantId ?? tenantId,
      );
      if (!won) report.conflicts += 1;
    }
    return report;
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
    const normalizedTenant = tenantId ? String(tenantId) : undefined;
    const cacheKey = `${normalizedTenant || "global"}:${collectionId}`;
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
        { tenantId: normalizedTenant as DatabaseId, bypassCache: true },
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
        noteWorkflowPresence(collectionId, normalizedTenant, false);
        return null;
      }

      const normalized = this.normalizeDefinition(items[0]);
      this._workflowByCollection.set(cacheKey, {
        value: normalized,
        exp: Date.now() + WorkflowService.WORKFLOW_CACHE_TTL_MS,
      });
      noteWorkflowPresence(collectionId, normalizedTenant, true);
      return normalized;
    } catch (err) {
      // If table doesn't exist yet, just assume no workflow
      if ((err as Error).message?.includes("no such table")) {
        this._workflowByCollection.set(cacheKey, {
          value: null,
          exp: Date.now() + WorkflowService.WORKFLOW_CACHE_TTL_MS,
        });
        noteWorkflowPresence(collectionId, normalizedTenant, false);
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
      states: parseJsonArrayField(raw?.states),
      transitions: parseJsonArrayField(raw?.transitions),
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
      history: parseJsonArrayField(raw?.history),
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
    options?: { bypassCache?: boolean },
  ): Promise<WorkflowInstance | null> {
    const dbAdapter = await getDbAdapter();
    try {
      const filter: Record<string, unknown> = { entryId };
      if (collectionId) filter.collectionId = collectionId;
      const instances = await dbAdapter.crud.findMany<any>(this.INSTANCES_COLLECTION, filter, {
        tenantId: tenantId as DatabaseId,
        // A CAS retry must never decide on a cached row.
        ...(options?.bypassCache ? { bypassCache: true } : {}),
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
    entryAuthorId?: string | null,
  ): WorkflowTransitionOption[] {
    const actorIsAdmin = isAdminActor(user);
    const actorRoles = callerRolesFor(user, roles);
    const currentStateId = instance?.currentState ?? "";
    const currentStateDef = workflow.states.find((state) => state.id === currentStateId);
    const hasBasePerm = actorIsAdmin || hasWorkflowTransitionPerm(user, actorRoles);

    // An enrolled entry whose stage the definition no longer has (left behind by
    // an edit before this migration existed) has no transitions to offer. Give
    // the admin an explicit per-entry recovery instead of an empty panel: the
    // synthetic option re-enrols the entry at the initial stage, trail intact.
    if (instance && !currentStateDef) {
      const initial = workflow.states.find((state) => state.isInitial) ?? workflow.states[0];
      return [
        {
          id: "workflow-recovery",
          from: currentStateId,
          to: initial?.id ?? "",
          label: initial ? `Re-enrol at "${initial.label}"` : "Re-enrol entry",
          requiresComment: false,
          allowed: Boolean(actorIsAdmin && initial?.id),
          reason: !initial?.id
            ? "This workflow definition has no initial stage — fix the definition first"
            : actorIsAdmin
              ? `The stage "${currentStateId}" no longer exists in this definition; re-enrolling keeps the trail`
              : "Only an administrator can re-enrol an entry whose workflow stage no longer exists",
        },
      ];
    }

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
            if (needed.length > 0 && !needed.some((roleId) => roleMatches(actorRoles, roleId))) {
              allowed = false;
              reason = `Requires role: ${needed.join(" or ")}`;
            } else {
              // Same rule the transition path enforces: neither the actor who
              // moved the entry into the current step nor the author/initial
              // submitter can sign off a final or role-gated forward step
              // (admins keep the explicit override).
              if (
                this.requiresIndependentApproval(workflow, transition) &&
                this.isSelfApproval(workflow, instance, user._id, entryAuthorId)
              ) {
                allowed = false;
                reason =
                  "You cannot approve your own content or content you moved into this step; another reviewer has to sign it off";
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
   * Tell every role that can act on the state the entry just entered that the
   * content is waiting for them.
   *
   * This is the one place a transition becomes actionable, so it is the only
   * producer of workflow notifications. Role-addressed rows are written ONCE
   * (all holders read the same row), and `eventKey` (the trail length) makes the
   * dedupe key unique per transition event while a retried write of the same
   * transition reuses it. Notification failure is logged, never thrown: a
   * message must not fail a transition that already committed.
   */
  private async notifyPendingTransitions(
    workflow: WorkflowDefinition,
    entryId: string,
    stateId: string,
    tenantId: string | undefined,
    eventKey: number,
  ): Promise<void> {
    const roleIds = new Set<string>();
    let hasOutgoing = false;
    for (const transition of workflow.transitions) {
      if (transition.from !== stateId) continue;
      hasOutgoing = true;
      for (const roleId of requiredRoleIds(transition)) roleIds.add(roleId);
    }
    const stateDef = workflow.states.find((state) => state.id === stateId);
    if (roleIds.size === 0 && hasOutgoing && !stateDef?.isFinal && !stateDef?.isInitial) {
      roleIds.add("reviewer");
    }
    if (roleIds.size === 0) return;

    const stateLabel = stateDef?.label ?? stateId;
    const tenantKey = tenantId && String(tenantId).length > 0 ? String(tenantId) : "global";
    const editUrl = `/en/collection/${workflow.collectionId}?edit=${encodeURIComponent(entryId)}`;

    for (const roleId of roleIds) {
      try {
        await deliver({
          tenantId: tenantId ?? null,
          recipientRoleId: roleId,
          kind: "notification",
          subject: `Review required: ${stateLabel}`,
          body: `An entry in "${workflow.collectionId}" is waiting at "${stateLabel}" for ${roleId}. Open: ${editUrl}`,
          threadId: entryId,
          dedupeKey: `workflow-transition:${tenantKey}:${entryId}:${stateId}:${roleId}:${eventKey}`,
          metadata: {
            source: "workflow",
            collectionId: workflow.collectionId,
            entryId,
            stateId,
            requiredRole: roleId,
            url: editUrl,
          },
        });
      } catch (error) {
        logger.warn(`[Workflow] could not notify role ${roleId} for ${entryId}:`, error);
      }
    }
  }

  /**
   * Notify the entry's author directly when their content is rejected (moved
   * backward) or reaches final approval, unless they performed the transition.
   */
  private async notifyAuthorOfOutcome(
    workflow: WorkflowDefinition,
    entryId: string,
    fromStateId: string,
    toStateId: string,
    actorId: string,
    tenantId: string | undefined,
    eventKey: number,
    comment?: string,
  ): Promise<void> {
    const targetStateDef = workflow.states.find((state) => state.id === toStateId);
    const isFinal = Boolean(targetStateDef?.isFinal);
    const isBackward = this.isBackwardTransition(workflow, fromStateId, toStateId);
    if (!isBackward && !isFinal) return;

    const entryAuthorId = await this.resolveEntryAuthorId(workflow.collectionId, entryId, tenantId);
    if (!entryAuthorId || entryAuthorId === String(actorId)) return;

    const stateLabel = targetStateDef?.label ?? toStateId;
    const tenantKey = tenantId && String(tenantId).length > 0 ? String(tenantId) : "global";
    const editUrl = `/en/collection/${workflow.collectionId}?edit=${encodeURIComponent(entryId)}`;
    const trimmedComment = comment?.trim();
    const subject = isBackward ? `Changes requested: ${stateLabel}` : `Approved: ${stateLabel}`;
    const body = isBackward
      ? `Your entry in "${workflow.collectionId}" was returned to "${stateLabel}"${trimmedComment ? `: ${trimmedComment}` : ""}. Open: ${editUrl}`
      : `Your entry in "${workflow.collectionId}" was approved (${stateLabel}). Open: ${editUrl}`;

    try {
      await deliver({
        tenantId: tenantId ?? null,
        recipientUserId: entryAuthorId,
        kind: "notification",
        subject,
        body,
        threadId: entryId,
        dedupeKey: `workflow-author:${tenantKey}:${entryId}:${toStateId}:${eventKey}`,
        metadata: {
          source: "workflow",
          outcome: isBackward ? "rejected" : "approved",
          collectionId: workflow.collectionId,
          entryId,
          stateId: toStateId,
          ...(isBackward && trimmedComment ? { comment: trimmedComment } : {}),
          url: editUrl,
        },
      });
    } catch (error) {
      logger.warn(`[Workflow] could not notify author ${entryAuthorId} for ${entryId}:`, error);
    }
  }

  /**
   * True when a transition is an approval step that cannot be self-approved:
   * - any transition into a final state, or
   * - any forward transition gated by an explicit `requiredRole`.
   */
  private requiresIndependentApproval(
    workflow: WorkflowDefinition,
    transition: WorkflowTransition,
  ): boolean {
    const targetIsFinal = workflow.states.find((state) => state.id === transition.to)?.isFinal;
    if (targetIsFinal) return true;
    if (requiredRoleIds(transition).length === 0) return false;
    const order = (stateId: string) => workflow.states.findIndex((state) => state.id === stateId);
    const from = order(transition.from);
    const to = order(transition.to);
    return from >= 0 && to >= 0 && to > from;
  }

  /** True when a transition moves content back to an earlier stage. */
  private isBackwardTransition(
    workflow: WorkflowDefinition,
    fromStateId: string,
    toStateId: string,
  ): boolean {
    const order = (stateId: string) => workflow.states.findIndex((state) => state.id === stateId);
    const from = order(fromStateId);
    const to = order(toStateId);
    return from >= 0 && to >= 0 && to < from;
  }

  /**
   * True when `userId` is not allowed to sign off an approval step:
   * - the entry's author (`entryAuthorId` / `instance.createdBy`),
   * - the actor who submitted the entry from the initial stage, or
   * - the actor who made the immediately preceding move.
   */
  private isSelfApproval(
    workflow: WorkflowDefinition,
    instance: WorkflowInstance | null,
    userId: string,
    entryAuthorId?: string | null,
  ): boolean {
    if (!instance) return false;
    const actor = String(userId);
    if (entryAuthorId && String(entryAuthorId) === actor) return true;
    const instanceCreator = (instance as { createdBy?: unknown }).createdBy;
    if (instanceCreator && String(instanceCreator) === actor) return true;
    const history = instance.history ?? [];
    const previousActor = history[history.length - 1]?.userId;
    if (previousActor && String(previousActor) === actor) return true;
    const initialStateId =
      workflow.states.find((state) => state.isInitial)?.id ?? workflow.states[0]?.id;
    if (
      initialStateId &&
      history.some((entry) => entry.fromState === initialStateId && String(entry.userId) === actor)
    ) {
      return true;
    }
    return false;
  }

  /**
   * Load a collection row best-effort (fails open to `null` when the collection
   * table is absent, e.g. unit-test stubs).
   */
  private async loadEntryRow(
    collectionId: string,
    entryId: string,
    tenantId?: string,
  ): Promise<Record<string, unknown> | null> {
    if (!collectionId || !entryId) return null;
    try {
      const dbAdapter = await getDbAdapter();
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
   * null) when the collection table is unavailable (e.g. unit-test stubs).
   */
  public async resolveEntryAuthorId(
    collectionId: string,
    entryId: string,
    tenantId?: string,
  ): Promise<string | null> {
    const row = await this.loadEntryRow(collectionId, entryId, tenantId);
    const createdBy = row?.createdBy;
    return createdBy ? String(createdBy) : null;
  }

  /**
   * Resolve display names (`username || email || id`) for every distinct user
   * referenced in `instance.history` and `instance.assigneeId` (A10).
   */
  public async resolveActorNames(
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
    const dbAdapter = await getDbAdapter();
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
  public async getPendingQueue(
    user: User,
    roles: Role[] = [],
    tenantId?: string,
  ): Promise<WorkflowQueueItem[]> {
    const dbAdapter = await getDbAdapter();
    const definitions = new Map<string, WorkflowDefinition>();
    try {
      const listedDefinitions = await dbAdapter.crud.findMany<BaseEntity>(
        this.DEFINITIONS_COLLECTION,
        {} as QueryFilter<BaseEntity>,
        { tenantId: tenantId as DatabaseId, bypassCache: true, limit: 5000 },
      );
      if (listedDefinitions?.success && Array.isArray(listedDefinitions.data)) {
        for (const row of listedDefinitions.data) {
          const def = this.normalizeDefinition(row as unknown as Record<string, unknown>);
          if (tenantId && def.tenantId && String(def.tenantId) !== String(tenantId)) continue;
          if (def.collectionId) definitions.set(def.collectionId, def);
        }
      }
    } catch (err) {
      if ((err as Error).message?.includes("no such table")) return [];
      throw err;
    }
    if (definitions.size === 0) return [];

    const allInstances = await this.listInstances({}, tenantId);
    // Deduplicate historic double-enrolments per (collectionId, entryId), keeping newest activity.
    const latestByEntry = new Map<string, WorkflowInstance>();
    const instanceActivity = (row: WorkflowInstance): number => {
      const updated = versionKey((row as unknown as { updatedAt?: unknown }).updatedAt);
      if (updated !== null) return updated;
      const last = row.history[row.history.length - 1];
      return Number(last?.timestamp ?? 0);
    };
    for (const instance of allInstances) {
      if (tenantId && instance.tenantId && String(instance.tenantId) !== String(tenantId)) continue;
      if (!instance.collectionId || !instance.entryId) continue;
      const key = `${instance.collectionId}:${instance.entryId}`;
      const existing = latestByEntry.get(key);
      if (!existing || instanceActivity(instance) >= instanceActivity(existing)) {
        latestByEntry.set(key, instance);
      }
    }

    const items: WorkflowQueueItem[] = [];
    for (const instance of latestByEntry.values()) {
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
      const preliminary = this.getTransitionOptions(workflow, candidateInstance, user, roles);
      if (!preliminary.some((option) => option.allowed)) continue;

      const row = await this.loadEntryRow(instance.collectionId, instance.entryId, tenantId);
      const entryAuthorId = row?.createdBy ? String(row.createdBy) : null;
      if (entryAuthorId) {
        const verified = this.getTransitionOptions(
          workflow,
          candidateInstance,
          user,
          roles,
          entryAuthorId,
        );
        if (!verified.some((option) => option.allowed)) continue;
      }

      const entryTitle = extractEntryTitle(row, instance.entryId);
      const updatedAt = instanceActivity(instance);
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

  /**
   * Pick the re-review state when a published entry on a gated collection is
   * edited: first non-initial, non-final review stage reachable from the
   * initial stage, falling back to the first intermediate stage or initial stage.
   */
  private resolveReopenState(workflow: WorkflowDefinition): WorkflowState | undefined {
    const initialState = workflow.states.find((state) => state.isInitial) ?? workflow.states[0];
    if (initialState) {
      for (const transition of workflow.transitions) {
        if (transition.from !== initialState.id) continue;
        const candidate = workflow.states.find((state) => state.id === transition.to);
        if (candidate && !candidate.isInitial && !candidate.isFinal) {
          return candidate;
        }
      }
    }
    const firstIntermediate = workflow.states.find((state) => !state.isInitial && !state.isFinal);
    return firstIntermediate ?? initialState;
  }

  /**
   * Reopen a gated workflow instance when a non-admin edits an already-published
   * entry whose workflow sits in a final state (A5).
   *
   * Atomically transitions the instance back to the first review/initial stage,
   * clears `assigneeId`, records `"Edited after approval — requires re-review"`,
   * and notifies pending reviewers. Returns `null` when no gated final-state
   * instance applies.
   */
  public async reopenPublishedOnEdit(
    collectionId: string,
    entryId: string,
    user: Pick<User, "_id"> & { email?: string },
    tenantId?: string,
  ): Promise<WorkflowInstance | null> {
    const workflow = await this.getWorkflowForCollection(collectionId, tenantId);
    if (!workflow || workflow.gatePublication !== true) return null;

    const targetState = this.resolveReopenState(workflow);
    if (!targetState) return null;

    const actorId = String(user._id ?? "");
    const actorEmail = typeof user.email === "string" ? user.email : "";
    let instance = await this.getWorkflowInstance(entryId, tenantId, collectionId, {
      bypassCache: true,
    });
    if (!instance) return null;

    const initialDef = workflow.states.find((state) => state.id === instance!.currentState);
    if (!initialDef?.isFinal || targetState.id === instance.currentState) return null;

    let fromState = instance.currentState;
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        const fresh = await this.getWorkflowInstance(entryId, tenantId, collectionId, {
          bypassCache: true,
        });
        if (!fresh) return null;
        const freshDef = workflow.states.find((state) => state.id === fresh.currentState);
        // Another concurrent edit already reopened this entry — nothing left to do.
        if (!freshDef?.isFinal) return fresh;
        instance = fresh;
        fromState = fresh.currentState;
      }

      const nextHistory: WorkflowHistoryEntry[] = [
        ...instance.history,
        {
          fromState,
          toState: targetState.id,
          userId: actorId,
          timestamp: Date.now(),
          comment: "Edited after approval — requires re-review",
        },
      ];
      const won = await this.casInstanceWrite(
        instance,
        fromState,
        {
          currentState: targetState.id,
          assigneeId: null,
          history: nextHistory,
        },
        tenantId,
      );
      if (won) {
        instance.currentState = targetState.id;
        delete instance.assigneeId;
        instance.history = nextHistory;
        break;
      }
      if (attempt >= TRANSITION_MAX_ATTEMPTS) {
        deny(
          `Another actor changed this workflow entry while reopening it for re-review (${TRANSITION_MAX_ATTEMPTS} attempts).`,
          409,
          "WORKFLOW_CONFLICT",
          { expectedState: fromState, targetState: targetState.id },
        );
      }
    }

    await auditLogService.logEvent({
      eventType: AuditEventType.WORKFLOW_TRANSITION,
      action: `Workflow reopened on edit: ${fromState} → ${targetState.id}`,
      actorId: actorId as DatabaseId,
      actorEmail,
      severity: "low",
      result: "success",
      details: {
        from: fromState,
        to: targetState.id,
        collectionId: instance.collectionId,
        entryId,
        comment: "Edited after approval — requires re-review",
        reason: "post-approval-edit",
      },
      targetType: "workflow_instance",
      targetId: entryId as DatabaseId,
      tenantId: tenantId as DatabaseId,
    });

    eventBus.emit("workflow:transitioned", {
      tenantId: String(tenantId || "global"),
      collection: instance.collectionId,
      entryId,
      user: { _id: actorId, email: actorEmail },
      data: { fromState, toState: targetState.id },
    });

    await this.notifyPendingTransitions(
      workflow,
      entryId,
      targetState.id,
      tenantId,
      instance.history.length,
    );

    return instance;
  }

  /**
   * Look up the newest staged draft for `(collectionId, entryId)` so final
   * approval can promote staged post-approval edits onto the live row (A5).
   */
  private async findStagedDraft(
    dbAdapter: IDBAdapter,
    collectionId: string,
    entryId: string,
    tenantId?: string,
  ): Promise<ContentDraft | null> {
    try {
      if (typeof dbAdapter.content?.drafts?.getLatestForContent === "function") {
        const res = await dbAdapter.content.drafts.getLatestForContent(entryId as DatabaseId, {
          tenantId: tenantId as DatabaseId,
        });
        if (
          res?.success &&
          res.data &&
          (!res.data.collectionId || String(res.data.collectionId) === String(collectionId))
        ) {
          return res.data;
        }
        return null;
      }
      if (typeof dbAdapter.crud?.findMany === "function") {
        const res = await dbAdapter.crud.findMany<BaseEntity>(
          this.DRAFTS_COLLECTION,
          { contentId: entryId, collectionId } as QueryFilter<BaseEntity>,
          { tenantId: tenantId as DatabaseId, bypassCache: true },
        );
        if (res?.success && Array.isArray(res.data) && res.data.length > 0) {
          const rows = [...(res.data as unknown as ContentDraft[])];
          rows.sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0));
          return rows[0] ?? null;
        }
      }
    } catch (error) {
      logger.debug("[Workflow] Staged draft lookup skipped during auto-publish:", error);
    }
    return null;
  }

  /** Remove a staged draft once its fields have landed on the live row. */
  private async deletePromotedDraft(
    dbAdapter: IDBAdapter,
    draft: ContentDraft,
    entryId: string,
    tenantId?: string,
  ): Promise<void> {
    try {
      if (draft._id && typeof dbAdapter.content?.drafts?.delete === "function") {
        await dbAdapter.content.drafts.delete(draft._id, {
          tenantId: tenantId as DatabaseId,
        });
      } else if (typeof dbAdapter.content?.drafts?.deleteForContent === "function") {
        await dbAdapter.content.drafts.deleteForContent(entryId as DatabaseId, {
          tenantId: tenantId as DatabaseId,
        });
      } else if (draft._id && typeof dbAdapter.crud?.delete === "function") {
        await dbAdapter.crud.delete(this.DRAFTS_COLLECTION, draft._id, {
          tenantId: tenantId as DatabaseId,
        });
      } else if (typeof dbAdapter.crud?.deleteMany === "function") {
        await dbAdapter.crud.deleteMany(
          this.DRAFTS_COLLECTION,
          { contentId: entryId } as QueryFilter<BaseEntity>,
          { tenantId: tenantId as DatabaseId },
        );
      }
    } catch (error) {
      logger.debug("[Workflow] Promoted staged draft but could not delete it:", error);
    }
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
    return this.isBackwardTransition(workflow, transition.from, transition.to);
  }

  /**
   * Compare-and-swap write of one workflow instance row.
   *
   * The new state and the appended history entry are written by the SAME
   * statement, gated on the version the decision was read from, so a lost race
   * can neither drop a decision from the trail nor move the state without it.
   *
   * The witness pairs `updatedAt` (the row version) with `currentState` (the
   * state the transition was computed from). Adapters stamp `updatedAt` with a
   * millisecond `now`, so two writes inside one millisecond can share a version;
   * the state witness makes that window harmless — a second decision taken from
   * the same source state can never apply after the first one moved the row.
   *
   * Returns `true` when this caller won the row, `false` when the row changed
   * underneath it.
   */
  private async casInstanceWrite(
    instance: WorkflowInstance,
    expectedState: string,
    patch: Record<string, unknown>,
    tenantId?: string,
  ): Promise<boolean> {
    const dbAdapter = await getDbAdapter();
    for (const candidate of casVersionCandidates(instance)) {
      const filter: Record<string, unknown> = {
        _id: instance._id,
        currentState: expectedState,
      };
      if (candidate !== CAS_NO_VERSION) filter.updatedAt = candidate;
      const result = await dbAdapter.crud.updateMany(
        this.INSTANCES_COLLECTION,
        filter as any,
        patch as any,
        { tenantId: tenantId as DatabaseId },
      );
      if (result && "success" in result && result.success === false) {
        deny(
          `Workflow transition could not be stored: ${result.error?.message ?? "unknown error"}`,
          500,
          "WORKFLOW_UPDATE_FAILED",
        );
      }
      const modified = Number(
        (result?.data as { modifiedCount?: number } | undefined)?.modifiedCount ?? 0,
      );
      if (modified > 0) return true;
    }
    return false;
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
    const actorIsAdmin = isAdminActor(user);
    const actorRoles = callerRolesFor(user, roles);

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
      if (!actorIsAdmin && !hasWorkflowTransitionPerm(user, actorRoles)) {
        deny("You do not have permission to start a workflow", 403, "FORBIDDEN");
      }

      if (targetStateId !== initialState) {
        const directFromInitial = workflow.transitions.find(
          (t) => t.from === initialState && t.to === targetStateId,
        );
        if (!directFromInitial) {
          deny(
            `This entry is not enrolled yet. Start the workflow in "${workflow.states.find((s) => s.id === initialState)?.label ?? initialState}" first.`,
            400,
            "WORKFLOW_NOT_STARTED",
          );
        }
        // Lazily enrol at the initial stage (idempotent) so an immediate
        // create → submit never races detached post-write enrolment, then
        // fall through into the full transition validator + CAS + inbox flow.
        instance = (await this.initializeWorkflow(entryId, collectionId, tenantId))!;
      } else {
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
        await this.notifyPendingTransitions(workflow, entryId, initialState, tenantId, 0);
        return started;
      }
    }

    if (!workflow) {
      deny("No workflow defined for this collection", 404, "NOT_FOUND");
    }

    // 2b. Recovery: the entry's stage is not part of the definition any more (a
    // definition edit made before this migration existed, or a definition
    // re-created after a delete). No transition can be derived from a stage that
    // no longer exists, so the only legal move is an admin re-enrolment at the
    // initial stage with the trail intact. This is the per-entry half of the
    // recovery; the bulk half is `scripts/repair-workflow-instances.ts`.
    if (!workflow.states.some((state) => state.id === instance!.currentState)) {
      const initialDef = workflow.states.find((state) => state.isInitial) ?? workflow.states[0];
      if (!initialDef) {
        deny("Workflow has no initial state", 400, "INVALID_TRANSITION");
      }
      if (targetStateId !== initialDef.id) {
        deny(
          `This entry's workflow stage "${instance!.currentState}" no longer exists in the definition. It can only be re-enrolled at the initial stage "${initialDef.label ?? initialDef.id}".`,
          400,
          "WORKFLOW_NEEDS_MIGRATION",
          { expectedState: initialDef.id, currentState: instance!.currentState },
        );
      }
      if (!actorIsAdmin) {
        deny(
          "Only an administrator can re-enrol an entry whose workflow stage no longer exists",
          403,
          "FORBIDDEN",
        );
      }
      const strandedFrom = instance!.currentState;
      const reEnrolHistory: WorkflowHistoryEntry[] = [
        ...instance!.history,
        {
          fromState: strandedFrom,
          toState: initialDef.id,
          userId: user._id,
          timestamp: Date.now(),
          comment: comment?.trim() || "Re-enrolled after the workflow definition changed",
        },
      ];
      const reEnrolled = await this.casInstanceWrite(
        instance!,
        strandedFrom,
        { currentState: initialDef.id, history: reEnrolHistory, assigneeId: null },
        tenantId,
      );
      if (!reEnrolled) {
        deny(
          "Another reviewer changed this entry while it was being re-enrolled. Reload the entry and decide again.",
          409,
          "WORKFLOW_CONFLICT",
          { expectedState: strandedFrom },
        );
      }
      instance!.currentState = initialDef.id;
      instance!.history = reEnrolHistory;
      await auditLogService.logEvent({
        eventType: AuditEventType.WORKFLOW_TRANSITION,
        action: `Workflow re-enrolled: ${strandedFrom} → ${initialDef.id}`,
        actorId: user._id as DatabaseId,
        actorEmail: user.email,
        severity: "low",
        result: "success",
        details: {
          from: strandedFrom,
          to: initialDef.id,
          collectionId: instance!.collectionId,
          entryId,
          comment: comment || "",
          reason: "stage-missing-after-definition-change",
        },
        targetType: "workflow_instance",
        targetId: entryId as DatabaseId,
        tenantId: tenantId as DatabaseId,
      });
      eventBus.emit("workflow:transitioned", {
        tenantId: String(tenantId || "global"),
        collection: instance!.collectionId,
        entryId,
        user: { _id: user._id, email: user.email },
        data: { fromState: strandedFrom, toState: initialDef.id },
      });
      await this.notifyPendingTransitions(
        workflow,
        entryId,
        initialDef.id,
        tenantId,
        reEnrolHistory.length,
      );
      return instance!;
    }

    // The state this decision was computed from: it is the CAS witness below.
    // Two reviewers acting on the same step both read it, and only one of them
    // may commit a transition against it.
    let oldState = instance!.currentState;
    let transitionId = "";

    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        // Lost the race: re-read before deciding again — a cached row would hand
        // back the very version that already lost.
        const fresh = await this.getWorkflowInstance(entryId, tenantId, instance!.collectionId, {
          bypassCache: true,
        });
        if (!fresh) {
          deny(
            "The workflow instance for this entry no longer exists. Reload the entry and decide again.",
            409,
            "WORKFLOW_CONFLICT",
            { expectedState: oldState },
          );
        }
        instance = fresh;
      }

      const fromState = instance!.currentState;

      // 3. Find valid transition — re-evaluated against the state actually read,
      // so a decision that stayed legal (another reviewer only claimed the entry,
      // or advanced it one step this target still reaches) can still commit.
      const transition = workflow.transitions.find(
        (t) => t.from === fromState && t.to === targetStateId,
      );
      if (!transition) {
        if (attempt === 1) {
          deny(
            `Invalid transition from ${fromState} to ${targetStateId}`,
            400,
            "INVALID_TRANSITION",
          );
        }
        // Only a retry lands here: the entry meanwhile sits at another step, so
        // the caller's decision was legal when it was made but is stale now —
        // that is a conflict (409), never a silent overwrite.
        deny(
          `This entry was moved to "${fromState}" by another reviewer while you were deciding. Reload it and decide again.`,
          409,
          "WORKFLOW_CONFLICT",
          { expectedState: oldState, currentState: fromState },
        );
      }
      transitionId = transition.id;
      oldState = fromState;

      // 4. RBAC Check (Enterprise Grade) — admins/super-admins keep an explicit
      // override, mirroring the assignee-lock and publication-gate semantics.
      if (!actorIsAdmin) {
        // 1. Check if user has general permission to transition
        const hasBasePerm = hasWorkflowTransitionPerm(user, actorRoles);
        if (!hasBasePerm) {
          deny("You do not have permission to execute workflow transitions", 403, "FORBIDDEN");
        }

        // 2. Check for specific transition roles when configured (OR semantics)
        const requiredRoles = requiredRoleIds(transition);
        if (
          requiredRoles.length > 0 &&
          !requiredRoles.some((roleId) => roleMatches(actorRoles, roleId))
        ) {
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

      // 4c. No self-approval: neither the entry's author, nor the actor who
      // submitted it from the initial stage, nor the actor who moved it into
      // the current step can sign off a final or role-gated forward step
      // (admins keep the explicit override).
      if (!actorIsAdmin && this.requiresIndependentApproval(workflow, transition)) {
        const entryAuthorId = await this.resolveEntryAuthorId(
          instance!.collectionId,
          entryId,
          tenantId,
        );
        if (this.isSelfApproval(workflow, instance, user._id, entryAuthorId)) {
          deny(
            "You cannot approve your own content or content you moved into this step; another reviewer has to sign it off",
            403,
            "SELF_APPROVAL",
          );
        }
      }

      // 4d. Assignment bookkeeping: only admins may pre-assign an arbitrary
      // reviewer during a transition; non-admins leave the target step
      // unclaimed so an eligible reviewer claims it via `assign()`. Clear
      // automatically when moving into a state that does not require an assignee.
      if (assigneeId) {
        if (!actorIsAdmin) {
          deny(
            "Only an administrator can set an assignee during a transition; claim the review step via assign() instead",
            403,
            "ASSIGNEE_FORBIDDEN",
          );
        }
        instance!.assigneeId = assigneeId;
      } else if (!targetStateDef?.requiresAssignee) {
        delete instance!.assigneeId;
      }

      // 5. Compare-and-swap: state AND trail travel in ONE statement, gated on
      // the version/state the decision was read from, so a lost update can never
      // separate the new state from its history entry.
      const nextHistory: WorkflowHistoryEntry[] = [
        ...instance!.history,
        {
          fromState,
          toState: targetStateId,
          userId: user._id,
          timestamp: Date.now(),
          comment,
        },
      ];
      const won = await this.casInstanceWrite(
        instance!,
        fromState,
        {
          currentState: targetStateId,
          // `undefined` keys are skipped by the SQL binders, so an explicit null
          // is the only way to clear a stale assignee lock.
          assigneeId: instance!.assigneeId ?? null,
          history: nextHistory,
        },
        tenantId,
      );
      if (won) {
        instance!.currentState = targetStateId;
        instance!.history = nextHistory;
        break;
      }
      if (attempt >= TRANSITION_MAX_ATTEMPTS) {
        deny(
          `Another reviewer changed this entry while the transition was being saved (${TRANSITION_MAX_ATTEMPTS} attempts). Reload the entry and decide again.`,
          409,
          "WORKFLOW_CONFLICT",
          { expectedState: oldState, targetState: targetStateId },
        );
      }
    }

    // 5b. Auto-publish entry when a gated workflow reaches a final state so
    // "Approve & Publish" actually makes the entry live (audit A1), and promote
    // any staged post-approval review draft onto the live row (A5).
    const landedStateDef = workflow.states.find((s) => s.id === targetStateId);
    if (landedStateDef?.isFinal && workflow.gatePublication) {
      try {
        const dbAdapter = await getDbAdapter();
        const stagedDraft = await this.findStagedDraft(
          dbAdapter,
          instance!.collectionId,
          entryId,
          tenantId,
        );
        const stagedFields = extractStagedDraftFields(stagedDraft);
        const publishPatch: Record<string, unknown> = stagedFields
          ? { ...stagedFields, status: "publish" }
          : { status: "publish" };
        const publishResult = await dbAdapter.crud.updateMany(
          collectionTableName(instance!.collectionId),
          { _id: entryId as DatabaseId } as QueryFilter<BaseEntity>,
          publishPatch as Partial<BaseEntity>,
          { tenantId: tenantId as DatabaseId },
        );
        if (stagedDraft && publishResult?.success !== false) {
          await this.deletePromotedDraft(dbAdapter, stagedDraft, entryId, tenantId);
        }
        if (publishResult?.success !== false) {
          const collectionId = instance!.collectionId;
          const tenantKey = String(tenantId || "default");
          const physicalId = collectionTableName(collectionId);
          const tags = [
            `collection:${collectionId}`,
            `count:${collectionId}`,
            `doc:${collectionId}:${entryId}`,
            "res:graphql",
            `res:graphql:${collectionId}`,
            `res:${collectionId}`,
          ];
          if (physicalId !== collectionId) {
            tags.push(`collection:${physicalId}`, `count:${physicalId}`);
          }
          const [cacheService, responseCache, requestCache] = await Promise.all([
            loadCacheService(),
            loadResponseCache(),
            loadRequestCache(),
          ]);
          requestCache.evictRequestCache(collectionId, tenantId);
          cacheService.bumpCollectionEpoch(collectionId, tenantId ?? null);
          await cacheService.clearByTags(tags, tenantKey);
          responseCache.invalidateLocal(collectionId, tenantKey, { entryIds: [entryId] });
        }
      } catch (error) {
        logger.debug("[Workflow] Could not auto-publish entry on final state:", error);
      }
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
        transitionId,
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

    // 8. Inbox: announce that the new state is waiting for its required role(s).
    await this.notifyPendingTransitions(
      workflow,
      entryId,
      targetStateId,
      tenantId,
      instance!.history.length,
    );

    // 8b. Author inbox: notify the author on rejection (backward move) or final approval.
    await this.notifyAuthorOfOutcome(
      workflow,
      entryId,
      oldState,
      targetStateId,
      String(user._id),
      tenantId,
      instance!.history.length,
      comment,
    );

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
    const actorRoles = callerRolesFor(user, roles);
    const isCurrentAssignee =
      Boolean(instance.assigneeId) && String(instance.assigneeId) === String(user._id);
    const isSelfClaim = !instance.assigneeId && String(assigneeId) === String(user._id);
    const canClaim = isSelfClaim && hasWorkflowTransitionPerm(user, actorRoles);
    if (!isAdminActor(user) && !isCurrentAssignee && !canClaim) {
      deny(
        "Only admins, the current assignee, or a reviewer claiming an unassigned step can assign a workflow entry",
        403,
        "FORBIDDEN",
      );
    }

    // Block the entry's author or submitter from claiming their own review step (audit C2).
    if (isSelfClaim && !isAdminActor(user)) {
      const entryAuthorId = await this.resolveEntryAuthorId(
        instance.collectionId,
        entryId,
        tenantId,
      );
      const workflow = await this.getWorkflowForCollection(instance.collectionId, tenantId);
      if (workflow && this.isSelfApproval(workflow, instance, user._id, entryAuthorId)) {
        deny(
          "You cannot claim a review step for your own content; another reviewer has to claim it",
          403,
          "SELF_APPROVAL",
        );
      }
    }

    const previousAssignee = instance.assigneeId;
    instance.assigneeId = assigneeId;
    const dbAdapter = await getDbAdapter();
    // Atomic claim: when claiming an unassigned step, gate on `assigneeId: null`
    // so two reviewers racing to claim cannot silently overwrite each other.
    const filter = isSelfClaim ? { _id: instance._id, assigneeId: null } : { _id: instance._id };
    const assigned = await dbAdapter.crud.updateMany(
      this.INSTANCES_COLLECTION,
      filter as any,
      { assigneeId } as any,
      { tenantId: tenantId as DatabaseId },
    );
    if (assigned && "success" in assigned && assigned.success === false) {
      deny(
        `Workflow assignment could not be stored: ${assigned.error?.message ?? "unknown error"}`,
        500,
        "WORKFLOW_UPDATE_FAILED",
      );
    }
    if (isSelfClaim) {
      const modified = Number(
        (assigned?.data as { modifiedCount?: number } | undefined)?.modifiedCount ?? 1,
      );
      if (modified === 0) {
        deny(
          "Another reviewer just claimed this step. Reload the entry to see the current assignee.",
          409,
          "WORKFLOW_CONFLICT",
        );
      }
    }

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
    if (!stateDef) {
      // The definition moved on without this entry (edited before the migration
      // existed, or re-created after a delete). Say so instead of reporting a
      // generic gate: the state is recoverable, and how.
      deny(
        `Content cannot be published: its workflow stage "${stateId}" no longer exists in the "${workflow.name}" definition. An administrator must re-enrol the entry (workflow action on the entry) or run scripts/repair-workflow-instances.ts --apply.`,
        403,
        WORKFLOW_NEEDS_MIGRATION,
        { currentState: stateId, collectionId, entryId },
      );
    }
    if (!stateDef.isFinal) {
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
    const normalizedTenant = tenantId ? String(tenantId) : undefined;
    const workflow = await this.getWorkflowForCollection(collectionId, normalizedTenant);

    if (!workflow) return null;

    const initialState = workflow.states?.find((s) => s.isInitial)?.id || workflow.states?.[0]?.id;
    if (!initialState) {
      logger.warn(`No valid initial state found for workflow: ${collectionId}`);
      return null;
    }

    const existing = await this.getWorkflowInstance(entryId, normalizedTenant, collectionId, {
      bypassCache: true,
    });
    if (existing) return existing;

    const dbAdapter = await getDbAdapter();
    const instance: WorkflowInstance = {
      entryId,
      collectionId,
      tenantId: normalizedTenant,
      currentState: initialState,
      history: [],
    };

    const result = await dbAdapter.crud.insert(this.INSTANCES_COLLECTION, instance as any, {
      tenantId: normalizedTenant as DatabaseId,
    });
    if (!result.success) {
      logger.warn(
        `[WorkflowService] Failed to enrol workflow instance for ${collectionId}/${entryId}: ${result.message ?? result.error?.message ?? "unknown error"}`,
      );
      return null;
    }
    instance._id = result.data._id as string;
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
   * Rejects a definition whose transitions name a role that does not exist.
   *
   * `requiredRole` is an authorization gate evaluated per transition. An unknown
   * name can never match, so the step is unpassable for every user — and the
   * refusal a reviewer sees at publish time ("This transition specifically
   * requires the role: reviewer") reads as a permission problem, not as a typo in
   * the definition. Fail at save, where an admin can fix it.
   */
  private async assertRequiredRolesExist(
    def: WorkflowDefinition,
    tenantId: string | undefined,
  ): Promise<void> {
    const required = new Set<string>();
    for (const transition of def.transitions) {
      for (const roleId of requiredRoleIds(transition)) required.add(roleId);
    }
    if (required.size === 0) return;

    const dbAdapter = await getDbAdapter();
    const auth = dbAdapter?.auth;
    if (!auth || typeof auth.getAllRoles !== "function") {
      // Cannot verify without a role table; the per-transition gate still applies.
      logger.warn(
        `[WorkflowService] Cannot verify requiredRole names for ${def.collectionId}: auth adapter unavailable`,
      );
      return;
    }
    let roles: Role[];
    try {
      const raw = await auth.getAllRoles(
        tenantId
          ? { tenantId: tenantId as DatabaseId }
          : (withSystemScope("migration") as BaseQueryOptions),
      );
      roles = Array.isArray(raw) ? raw : [];
    } catch (err) {
      logger.warn(
        `[WorkflowService] Cannot verify requiredRole names for ${def.collectionId}: ${(err as Error).message}`,
      );
      return;
    }
    // An empty role table means the adapter is not initialised rather than
    // "no roles exist": boot reconciliation guarantees the built-in catalog, so
    // refusing here would make every save fail on a half-started install.
    if (roles.length === 0) return;

    const unknown = [...required].filter((roleId) => !roleMatches(roles, roleId));
    if (unknown.length > 0) {
      deny(
        `Workflow definition names a role that does not exist: ${unknown.join(", ")}. Known roles: ${roles
          .map((role) => String(role._id ?? role.name ?? ""))
          .filter(Boolean)
          .join(", ")}`,
        400,
        "UNKNOWN_REQUIRED_ROLE",
      );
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

    // `needs_migration` is the service's own marker for instances whose stage an
    // edit removed. A definition that declares it would make that state
    // indistinguishable from a real one.
    for (const state of def.states) {
      if (state.id === WORKFLOW_NEEDS_MIGRATION) {
        deny(
          `"${WORKFLOW_NEEDS_MIGRATION}" is reserved for entries whose stage no longer exists and cannot be declared as a workflow state`,
          400,
          "INVALID_STATE",
        );
      }
    }

    for (const t of def.transitions) {
      if (!stateIds.has(t.from)) deny(`Transition references unknown 'from' state: ${t.from}`, 400);
      if (!stateIds.has(t.to)) deny(`Transition references unknown 'to' state: ${t.to}`, 400);
      // A self-loop moves a row to the state it already sits in: the transition
      // has no state witness, so two concurrent calls on it could not be told
      // apart by the CAS in `transition()`.
      if (t.from === t.to) {
        deny(`Transition "${t.id}" must move between two different states`, 400);
      }
    }
  }
}

export const workflowService = new WorkflowService();
