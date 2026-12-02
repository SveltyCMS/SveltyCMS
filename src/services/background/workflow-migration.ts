/**
 * @file src/services/background/workflow-migration.ts
 * @description Pure migration planning for enrolled workflow instances.
 *
 * A workflow definition is edited as a whole: `saveWorkflow` replaces `states`
 * and `transitions` in one write, while every instance keeps the stage id it was
 * enrolled in. An edited definition therefore used to strand entries with zero
 * transition options and a permanent `assertPublishAllowed` refusal — no stage
 * matched, so nothing could move the entry and nothing told anyone why.
 *
 * This module owns the mapping rules and nothing else (no DB, no logging), so the
 * behaviour is unit-testable:
 *
 * 1. The stage id still exists → the instance stays put (unless that stage became
 *    a dead end: non-final with no outgoing transition).
 * 2. The id is gone but the previous stage's LABEL still exists exactly once →
 *    the entry follows the step to its new id (a builder that re-issues ids on
 *    save, or a stage deleted and re-created under the same name).
 * 3. Anything else → the instance is marked with the reserved
 *    `__needs_migration__` stage: an explicit, listable state instead of a silent
 *    block. The next save or `scripts/repair-workflow-instances.ts` restores it
 *    as soon as a stage matches its recorded origin again.
 *
 * @features
 * - Reserved `__needs_migration__` instance stage
 * - Id-first, label-second stage mapping
 * - Dead-end detection (non-final stage without outgoing transitions)
 * - Origin recovery for already flagged instances
 */

import type {
  WorkflowDefinition,
  WorkflowHistoryEntry,
  WorkflowInstance,
  WorkflowState,
} from "@src/types/workflow-types";

/**
 * Reserved instance stage for entries whose stage no longer exists in the
 * definition. The id is namespaced so it can never collide with a builder id
 * (`state_<uuid>`) and `validateTopology` refuses definitions that declare it.
 */
export const WORKFLOW_NEEDS_MIGRATION = "__needs_migration__";

/** Human label the admin surfaces use for the reserved stage. */
export const WORKFLOW_NEEDS_MIGRATION_LABEL = "Needs migration";

/** Why an entry cannot be mapped onto the current definition. */
export type MigrationReason =
  /** The stage is gone and no stage carries its label any more. */
  | "stage-removed"
  /** Several stages in the new definition carry the old label. */
  | "ambiguous-label"
  /** The instance sits in a stage neither the previous nor the new definition knew. */
  | "unknown-stage"
  /** The stage exists but is not final and has no outgoing transition. */
  | "dead-end";

export type MigrationPlan =
  | { kind: "unchanged"; stateId: string; stage: WorkflowState }
  | { kind: "mapped"; fromState: string; toState: string; via: "id" | "label" }
  | { kind: "needs-migration"; fromState: string; reason: MigrationReason };

export interface MigrationPlanInput {
  /** Definition before the change; `null` when only the stored one is known. */
  previous: WorkflowDefinition | null;
  /** Definition being stored / currently stored. */
  next: WorkflowDefinition;
  /** The stage the instance sits in (may be the reserved stage). */
  currentState: string;
  /** For a flagged instance: the stage the trail says it came from. */
  originState?: string;
}

/** SQL engines hand JSON columns back as TEXT depending on the path taken. */
function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** States of a definition, tolerant to a raw (un-normalised) row. */
export function definitionStates(definition: WorkflowDefinition | null): WorkflowState[] {
  return definition ? asArray<WorkflowState>(definition.states) : [];
}

/** Transitions of a definition, tolerant to a raw (un-normalised) row. */
export function definitionTransitions(definition: WorkflowDefinition | null) {
  return definition
    ? asArray<WorkflowDefinition["transitions"][number]>(definition.transitions)
    : [];
}

function stageOf(
  definition: WorkflowDefinition | null,
  stageId: string,
): WorkflowState | undefined {
  if (!stageId) return undefined;
  return definitionStates(definition).find((state) => String(state.id) === stageId);
}

/** A stage an entry can never leave: not final and without an outgoing step. */
export function isDeadEndStage(definition: WorkflowDefinition, stage: WorkflowState): boolean {
  if (stage.isFinal === true) return false;
  return !definitionTransitions(definition).some(
    (transition) => String(transition.from) === String(stage.id),
  );
}

function normaliseLabel(label: unknown): string {
  return typeof label === "string" ? label.trim() : "";
}

/**
 * The stage a flagged instance came from, read from its trail: the last entry
 * that moved it into the reserved stage. `undefined` when the trail cannot say.
 */
export function migrationOrigin(instance: Pick<WorkflowInstance, "history">): string | undefined {
  const history = asArray<WorkflowHistoryEntry>(instance.history);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (String(entry?.toState) !== WORKFLOW_NEEDS_MIGRATION) continue;
    const from = String(entry?.fromState ?? "");
    if (from && from !== WORKFLOW_NEEDS_MIGRATION) return from;
  }
  return undefined;
}

/**
 * Map one instance stage onto a definition.
 *
 * `fromState` in the result is the stage the row currently sits in (which for a
 * flagged instance is the reserved stage), so the caller can write the trail
 * without re-deriving it.
 */
export function planInstanceStateMigration(input: MigrationPlanInput): MigrationPlan {
  const { previous, next, currentState } = input;
  const flagged = currentState === WORKFLOW_NEEDS_MIGRATION;
  const stageId = flagged ? (input.originState ?? "") : currentState;

  if (!stageId) {
    return { kind: "needs-migration", fromState: currentState, reason: "unknown-stage" };
  }

  const current = stageOf(next, stageId);
  if (current) {
    if (isDeadEndStage(next, current)) {
      return { kind: "needs-migration", fromState: currentState, reason: "dead-end" };
    }
    if (!flagged) return { kind: "unchanged", stateId: current.id, stage: current };
    // A previously flagged entry whose stage is back in the definition.
    return { kind: "mapped", fromState: currentState, toState: current.id, via: "id" };
  }

  const previousStage = stageOf(previous, stageId);
  if (!previousStage) {
    return { kind: "needs-migration", fromState: currentState, reason: "unknown-stage" };
  }

  const label = normaliseLabel(previousStage.label);
  if (!label) {
    return { kind: "needs-migration", fromState: currentState, reason: "stage-removed" };
  }
  const successors = definitionStates(next).filter(
    (state) => normaliseLabel(state.label) === label,
  );
  if (successors.length === 0) {
    return { kind: "needs-migration", fromState: currentState, reason: "stage-removed" };
  }
  if (successors.length > 1) {
    return { kind: "needs-migration", fromState: currentState, reason: "ambiguous-label" };
  }
  const target = successors[0];
  if (isDeadEndStage(next, target)) {
    return { kind: "needs-migration", fromState: currentState, reason: "dead-end" };
  }
  return { kind: "mapped", fromState: currentState, toState: target.id, via: "label" };
}

export interface PlannedMigration {
  instance: WorkflowInstance;
  plan: MigrationPlan;
}

/**
 * Plan every listed instance of one collection against one definition change.
 * Flagged instances carry their origin from the trail, so a re-added stage is
 * restored instead of leaving the entry marked forever.
 */
export function planDefinitionMigration(
  instances: WorkflowInstance[],
  previous: WorkflowDefinition | null,
  next: WorkflowDefinition,
): PlannedMigration[] {
  return instances.map((instance) => ({
    instance,
    plan: planInstanceStateMigration({
      previous,
      next,
      currentState: instance.currentState,
      originState: migrationOrigin(instance),
    }),
  }));
}

/** Trail entry written by a migration/repair write (keeps history auditable). */
export function migrationHistoryEntry(
  plan: Extract<MigrationPlan, { kind: "mapped" | "needs-migration" }>,
  actorId: string,
  now: number,
): WorkflowHistoryEntry {
  const toState = plan.kind === "mapped" ? plan.toState : WORKFLOW_NEEDS_MIGRATION;
  const comment =
    plan.kind === "mapped"
      ? `workflow migration: stage "${plan.fromState}" was replaced by "${plan.toState}" (${plan.via} match)`
      : `workflow migration: stage "${plan.fromState}" no longer exists (${plan.reason}) — entry needs migration`;
  return {
    fromState: plan.fromState,
    toState,
    userId: actorId,
    timestamp: now,
    comment,
  };
}
