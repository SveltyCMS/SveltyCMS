/**
 * @file src/plugins/ab-testing/ledger.ts
 * @description Adapter-portable assignment and conversion ledger for the A/B
 * Testing plugin.
 *
 * Every read and write goes through `dbAdapter.crud.*` with an explicit
 * `tenantId`, so the same code path runs on SQLite, PostgreSQL, MariaDB and
 * MongoDB — no engine-specific advisory locks or raw SQL. Visitor ids stored
 * here are pseudonyms (HMAC), never raw identifiers.
 *
 * Features:
 * - Sticky assignment lookup (tenant + experiment + visitor)
 * - Deduplicated goal recording (one conversion per assignment + goal)
 * - Portable tally → `VariantSample[]` for the stats module
 * - Fail-soft: a ledger write never breaks the page render
 */

import type { BaseEntity, DatabaseId } from "@src/content/types";
import type { EntityCreate, IDBAdapter, QueryFilter } from "@src/databases/db-interface";
import type { VariantSample } from "./stats";

export const AB_ASSIGNMENTS_COLLECTION = "plugin_ab-testing_assignments";
export const AB_EVENTS_COLLECTION = "plugin_ab-testing_events";
export const AB_EXPERIMENTS_COLLECTION = "plugin_ab-testing_experiments";

export interface AbAssignmentRow extends BaseEntity {
  experimentId: string;
  variantId: string;
  visitorId: string;
  placement?: string | null;
  context?: Record<string, unknown> | null;
}

export interface AbEventRow extends BaseEntity {
  experimentId: string;
  variantId: string;
  visitorId: string;
  assignmentId: string;
  goal: string;
  value?: number | null;
}

export interface RecordAssignmentInput {
  tenantId: string;
  experimentId: string;
  variantId: string;
  visitorId: string;
  placement?: string;
  context?: Record<string, unknown>;
}

export interface RecordGoalInput {
  tenantId: string;
  assignmentId: string;
  goal: string;
  value?: number;
}

/** Existing sticky assignment for a visitor, or null. */
export async function findAssignment(
  db: IDBAdapter,
  tenantId: string,
  experimentId: string,
  visitorId: string,
): Promise<AbAssignmentRow | null> {
  const tid = tenantId as DatabaseId;
  const filter: QueryFilter<AbAssignmentRow> = { tenantId: tid, experimentId, visitorId };
  const result = await db.crud.findOne<AbAssignmentRow>(AB_ASSIGNMENTS_COLLECTION, filter, {
    tenantId: tid,
  });
  return result.success ? (result.data ?? null) : null;
}

/**
 * Record the first assignment for a visitor. Returns the canonical sticky row
 * (the existing one when the visitor was already assigned). Duplicate rows can
 * still arise under a genuine race; tallying dedupes by `visitorId`, so the
 * counts stay correct without a unique index.
 */
export async function recordAssignment(
  db: IDBAdapter,
  input: RecordAssignmentInput,
): Promise<AbAssignmentRow | null> {
  const existing = await findAssignment(db, input.tenantId, input.experimentId, input.visitorId);
  if (existing) return existing;
  const data: EntityCreate<AbAssignmentRow> = {
    tenantId: input.tenantId as DatabaseId,
    experimentId: input.experimentId,
    variantId: input.variantId,
    visitorId: input.visitorId,
    placement: input.placement ?? null,
    context: input.context ?? null,
  };
  const result = await db.crud.insert<AbAssignmentRow>(AB_ASSIGNMENTS_COLLECTION, data, {
    tenantId: input.tenantId as DatabaseId,
  });
  return result.success ? (result.data ?? null) : null;
}

/**
 * Record a server-confirmed conversion. The assignment must exist for the
 * tenant (the signed ticket prevents forgery, this check prevents a ticket
 * that outlived a ledger reset from creating orphan events). One event per
 * (assignment, goal).
 */
export async function recordGoal(db: IDBAdapter, input: RecordGoalInput): Promise<boolean> {
  const assignment = await db.crud.findById<AbAssignmentRow>(
    AB_ASSIGNMENTS_COLLECTION,
    input.assignmentId as DatabaseId,
    { tenantId: input.tenantId as DatabaseId },
  );
  if (!assignment.success || !assignment.data) return false;
  const row = assignment.data;

  const duplicateFilter: QueryFilter<AbEventRow> = {
    tenantId: input.tenantId as DatabaseId,
    assignmentId: input.assignmentId,
    goal: input.goal,
  };
  const duplicate = await db.crud.findOne<AbEventRow>(AB_EVENTS_COLLECTION, duplicateFilter, {
    tenantId: input.tenantId as DatabaseId,
  });
  if (duplicate.success && duplicate.data) return true;

  const data: EntityCreate<AbEventRow> = {
    tenantId: input.tenantId as DatabaseId,
    experimentId: row.experimentId,
    variantId: row.variantId,
    visitorId: row.visitorId,
    assignmentId: input.assignmentId,
    goal: input.goal,
    value: input.value ?? null,
  };
  const result = await db.crud.insert<AbEventRow>(AB_EVENTS_COLLECTION, data, {
    tenantId: input.tenantId as DatabaseId,
  });
  return result.success;
}

/**
 * Tally per-variant unique visitors and converted visitors. Conversions are
 * deduped by visitor, so a visitor who converts twice counts once.
 */
export async function tallyExperiment(
  db: IDBAdapter,
  tenantId: string,
  experimentId: string,
  variants: readonly { id: string; weight: number }[],
  limit = 500_000,
): Promise<VariantSample[]> {
  const tid = tenantId as DatabaseId;
  const assignmentFilter: QueryFilter<AbAssignmentRow> = { tenantId: tid, experimentId };
  const eventFilter: QueryFilter<AbEventRow> = { tenantId: tid, experimentId };
  const [assignments, events] = await Promise.all([
    db.crud.findMany<AbAssignmentRow>(AB_ASSIGNMENTS_COLLECTION, assignmentFilter, {
      tenantId: tid,
      limit,
      fields: ["variantId", "visitorId"],
    }),
    db.crud.findMany<AbEventRow>(AB_EVENTS_COLLECTION, eventFilter, {
      tenantId: tid,
      limit,
      fields: ["variantId", "visitorId"],
    }),
  ]);

  const visitorsByVariant = new Map<string, Set<string>>();
  const convertedByVariant = new Map<string, Set<string>>();
  for (const variant of variants) {
    visitorsByVariant.set(variant.id, new Set());
    convertedByVariant.set(variant.id, new Set());
  }

  if (assignments.success) {
    for (const row of assignments.data ?? []) {
      visitorsByVariant.get(row.variantId)?.add(row.visitorId);
    }
  }
  if (events.success) {
    for (const row of events.data ?? []) {
      if (convertedByVariant.has(row.variantId)) {
        convertedByVariant.get(row.variantId)!.add(row.visitorId);
      }
    }
  }

  return variants.map((variant) => ({
    id: variant.id,
    weight: variant.weight,
    visitors: visitorsByVariant.get(variant.id)?.size ?? 0,
    convertedVisitors: convertedByVariant.get(variant.id)?.size ?? 0,
  }));
}
