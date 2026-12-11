/**
 * @file src/plugins/smart-importer/import-lifecycle.ts
 * @description Import lifecycle: duplicate-free replace, workflow enrolment and
 * artifact retention.
 *
 * The importer writes rows with the raw CRUD adapter (no SDK post-write hook), so
 * three lifecycle duties were previously nobody's job:
 *
 * - **Replace, not append.** A re-import of the same external document used the
 *   bulk-insert fast path and appended a second row with a fresh `_id`. Relations
 *   and the workflow instance still pointed at the old row, so the new copy
 *   looked un-published and the old copy was orphaned.
 * - **Workflow state.** The obvious "just update the row" fix is worse: the
 *   migration payload always carries `status: "draft"` and a fresh
 *   `_transactionToken`, so an update silently demoted a published entry back to
 *   draft (the workflow instance still said "published") and re-stamped it as
 *   owned by the new transaction — a later rollback then deleted content that
 *   predated the import. {@link preserveImportedLifecycleState} keeps the
 *   workflow-owned fields (`status`, publish markers, workflow bindings) and the
 *   original provenance (`_transactionToken`, `createdAt`) on every replace.
 * - **Enrolment.** Rows created by the import path were never enrolled into the
 *   collection's review workflow (`initializeWorkflow` only ran from the SDK
 *   post-write hook). Every row this module writes — including the translation
 *   rows written from the import path — is enrolled through the same
 *   `initializeWorkflow` call normal creates use, which is idempotent, so it also
 *   repairs rows that a previous import created un-enrolled.
 *
 * Plus {@link sweepImportArtifacts}: the ledger, dead-letter queue, audit chain,
 * resumable checkpoints and delta highwater rows accumulate forever. The sweep
 * deletes rows older than N days (default {@link DEFAULT_IMPORT_RETENTION_DAYS}),
 * dry-run by default, and never deletes a row whose age it cannot prove.
 */

import { nowISODateString } from "@utils/date";

// ============================================================================
// Types
// ============================================================================

/** Minimal CRUD surface the lifecycle needs (satisfied by every DB adapter). */
export interface ImportLifecycleDb {
  crud: {
    findOne: (collection: string, query: Record<string, unknown>) => Promise<unknown>;
    findMany: (
      collection: string,
      query?: Record<string, unknown>,
      options?: unknown,
    ) => Promise<unknown>;
    insert: (
      collection: string,
      data: Record<string, unknown>,
      options?: unknown,
    ) => Promise<unknown>;
    update: (
      collection: string,
      id: string,
      data: Record<string, unknown>,
      options?: unknown,
    ) => Promise<unknown>;
    deleteMany: (collection: string, query: Record<string, unknown>) => Promise<unknown>;
  };
}

/**
 * Enrols one entry into its collection's workflow. Mirrors
 * `WorkflowService.initializeWorkflow` (idempotent: an existing instance wins).
 */
export type WorkflowEnrolFn = (
  entryId: string,
  collectionId: string,
  tenantId?: string | null,
) => Promise<unknown>;

export interface WriteImportedEntryOptions {
  /** Import source id used as the natural key (defaults to `payload._externalId`). */
  sourceId?: string;
  transactionToken?: string;
  tenantId?: string | null;
  /** Injectable enrolment seam (defaults to the workflow service). */
  enrol?: WorkflowEnrolFn;
}

export interface ImportedWriteResult {
  action: "inserted" | "updated";
  id: string;
  /** True when the workflow service answered (a collection without a workflow is a no-op). */
  enrolled: boolean;
  /** Workflow-owned fields carried over from the existing row on a replace. */
  preservedFields: string[];
}

export interface ImportedTranslation {
  locale: string;
  title?: string;
  content?: string;
  slug?: string;
  excerpt?: string;
}

export interface ImportedTranslationParent {
  externalId: string;
  title?: string;
  slug?: string;
  languageCode?: string;
}

// ============================================================================
// Workflow-owned state
// ============================================================================

/**
 * Fields the workflow (and the publish gate) own once an entry is enrolled.
 *
 * A replace must never write these from the import payload — the importer only
 * knows "draft", and storing that would demote a reviewed entry while its
 * workflow instance kept the old stage.
 */
export const WORKFLOW_OWNED_FIELDS = [
  "status",
  "publishedAt",
  "publishedBy",
  "unpublishedAt",
  "publishDate",
  "workflowState",
  "workflowAssigneeId",
  "workflowHistory",
  "workflowStartedAt",
  "_workflowState",
  "_workflowInstanceId",
  "_workflowAssigneeId",
  "_workflowHistory",
  "_publishedAt",
  "_publishedBy",
] as const;

/**
 * Provenance of the first import. Re-stamping it on every re-import would make
 * a rollback of the latest transaction delete content that existed before it.
 */
export const IMPORT_PROVENANCE_FIELDS = ["_transactionToken", "createdAt", "createdBy"] as const;

/**
 * Merges an incoming import payload onto the row that already holds this
 * external document, keeping lifecycle state that the import cannot legitimately
 * derive: workflow-owned fields and the original import provenance.
 */
export function preserveImportedLifecycleState(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): { payload: Record<string, unknown>; preservedFields: string[] } {
  const payload: Record<string, unknown> = { ...incoming };
  const preservedFields: string[] = [];

  for (const field of WORKFLOW_OWNED_FIELDS) {
    const current = existing[field];
    if (current === undefined || current === null) {
      // Never invent lifecycle state the existing row does not have.
      delete payload[field];
      continue;
    }
    payload[field] = current;
    if (incoming[field] !== current) preservedFields.push(field);
  }

  for (const field of IMPORT_PROVENANCE_FIELDS) {
    const current = existing[field];
    if (current === undefined || current === null) continue;
    payload[field] = current;
    if (incoming[field] !== current) preservedFields.push(field);
  }

  payload._id = existing._id;
  // A stub upgraded by the real document is no longer a stub, and the row id is
  // kept so the relations resolved against the stub stay valid.
  if (existing._isStub === true) payload._isStub = false;

  return { payload, preservedFields };
}

// ============================================================================
// Enrolment
// ============================================================================

let defaultEnrolFn: WorkflowEnrolFn | null = null;

/** Resolves the production enrolment call once; `null` when the service is unavailable. */
async function resolveDefaultEnrolFn(): Promise<WorkflowEnrolFn | null> {
  if (defaultEnrolFn) return defaultEnrolFn;
  try {
    const { workflowService } = await import("@src/services/background/workflow-service");
    defaultEnrolFn = (entryId, collectionId, tenantId) =>
      workflowService.initializeWorkflow(entryId, collectionId, tenantId ?? undefined);
    return defaultEnrolFn;
  } catch {
    return null;
  }
}

/**
 * Enrols one imported row into its collection workflow.
 *
 * Best-effort by contract: an import must not fail because the workflow service
 * or its tables are unavailable (fresh installs have neither). Never throws.
 */
export async function enrolImportedEntry(
  collectionId: string,
  entryId: string,
  options: { tenantId?: string | null; enrol?: WorkflowEnrolFn } = {},
): Promise<boolean> {
  if (!entryId) return false;
  try {
    const enrol = options.enrol ?? (await resolveDefaultEnrolFn());
    if (!enrol) return false;
    await enrol(entryId, collectionId, options.tenantId ?? null);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Result unwrapping
// ============================================================================

function unwrapDoc<T>(result: unknown): T | null {
  if (!result || typeof result !== "object") return null;
  if ("success" in result) {
    const wrapped = result as { success: boolean; data?: T | null };
    if (wrapped.success === false) return null;
    return (wrapped.data as T) ?? null;
  }
  return result as T;
}

function unwrapList<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const doc = unwrapDoc<T[] | { data?: T[]; items?: T[] }>(result);
  if (Array.isArray(doc)) return doc as T[];
  const nested = doc as { data?: T[]; items?: T[] } | null;
  if (Array.isArray(nested?.data)) return nested.data as T[];
  if (Array.isArray(nested?.items)) return nested.items as T[];
  return [];
}

function readId(result: unknown, fallback: string): string {
  const doc = unwrapDoc<Record<string, unknown>>(result);
  const id = doc?._id ?? (doc as { id?: unknown } | null)?.id;
  return id === undefined || id === null ? fallback : String(id);
}

// ============================================================================
// Writes
// ============================================================================

/** Finds the row that already holds an external document, if any. */
export async function findImportedEntry(
  db: ImportLifecycleDb,
  collection: string,
  sourceId: string,
): Promise<Record<string, unknown> | null> {
  return unwrapDoc<Record<string, unknown>>(
    await db.crud.findOne(collection, { _externalId: sourceId }),
  );
}

/**
 * Writes one imported entry, keyed on its import source id.
 *
 * Existing row → update in place (same `_id`, workflow state preserved), so a
 * re-import never duplicates and never strands the workflow instance. Missing
 * row → insert, then enrol exactly like a normal create.
 */
export async function writeImportedEntry(
  db: ImportLifecycleDb,
  collection: string,
  entry: { externalId: string },
  payload: Record<string, unknown>,
  options: WriteImportedEntryOptions = {},
): Promise<ImportedWriteResult> {
  const sourceId = options.sourceId ?? String(payload._externalId ?? entry.externalId);
  const incoming: Record<string, unknown> = { ...payload, _externalId: sourceId };
  if (options.transactionToken && !incoming._lastImportToken) {
    incoming._lastImportToken = options.transactionToken;
  }

  const existing = await findImportedEntry(db, collection, sourceId);

  if (existing) {
    const { payload: merged, preservedFields } = preserveImportedLifecycleState(existing, incoming);
    const id = String(existing._id);
    // Every adapter exposes `crud.update(collection, id, data, options)`; there is
    // no `updateOne(collection, query, data)` on the CRUD surface, so the old
    // call made every re-import fail with “updateOne is not a function”.
    await db.crud.update(collection, id, merged, { tenantId: options.tenantId });
    const enrolled = await enrolImportedEntry(collection, id, {
      tenantId: options.tenantId,
      enrol: options.enrol,
    });
    return { action: "updated", id, enrolled, preservedFields };
  }

  const inserted = await db.crud.insert(collection, incoming);
  const id = readId(inserted, sourceId);
  const enrolled = await enrolImportedEntry(collection, id, {
    tenantId: options.tenantId,
    enrol: options.enrol,
  });
  return { action: "inserted", id, enrolled, preservedFields: [] };
}

/**
 * Localized variants carried by a parsed entry (`rawCustomFields._translations`).
 * A string value is the translated title, an object may carry title/content/
 * slug/excerpt.
 */
export function extractEntryTranslations(entry: {
  languageCode?: string;
  rawCustomFields?: Record<string, unknown>;
}): ImportedTranslation[] {
  const raw = entry.rawCustomFields?._translations;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];

  const sourceLocale = (entry.languageCode || "").toLowerCase();
  const translations: ImportedTranslation[] = [];

  for (const [locale, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!locale || locale.toLowerCase() === sourceLocale) continue;
    if (typeof value === "string") {
      translations.push({ locale, title: value });
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const fields = value as Record<string, unknown>;
    translations.push({
      locale,
      title: fields.title === undefined ? undefined : String(fields.title),
      content: fields.content === undefined ? undefined : String(fields.content),
      slug: fields.slug === undefined ? undefined : String(fields.slug),
      excerpt: fields.excerpt === undefined ? undefined : String(fields.excerpt),
    });
  }

  return translations;
}

/**
 * Writes one translation row from the import path.
 *
 * Translation writes are ordinary creates for lifecycle purposes: they get their
 * own `_externalId` (`<parent>:<locale>`) so a re-import replaces rather than
 * duplicates them, and they are enrolled into the workflow like any other new
 * entry — the gap that left imported translations permanently un-enrolled.
 */
export async function writeImportedTranslation(
  db: ImportLifecycleDb,
  collection: string,
  parent: ImportedTranslationParent,
  translation: ImportedTranslation,
  options: WriteImportedEntryOptions = {},
): Promise<ImportedWriteResult> {
  const sourceId = `${parent.externalId}:${translation.locale}`;
  const timestamp = nowISODateString();
  const payload: Record<string, unknown> = {
    title: translation.title ?? parent.title ?? "",
    slug:
      translation.slug ??
      (parent.slug
        ? `${parent.slug}-${translation.locale}`
        : `${parent.externalId}-${translation.locale}`),
    status: "draft",
    _isMigrationPayload: true,
    _externalId: sourceId,
    _translationOf: parent.externalId,
    _locale: translation.locale,
    _sourceLocale: parent.languageCode ?? "",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  if (translation.content !== undefined) payload.content = translation.content;
  if (translation.excerpt !== undefined) payload.excerpt = translation.excerpt;
  if (options.transactionToken) payload._transactionToken = options.transactionToken;

  return writeImportedEntry(db, collection, { externalId: sourceId }, payload, {
    ...options,
    sourceId,
  });
}

/** Writes every localized variant of one entry. */
export async function writeImportedTranslations(
  db: ImportLifecycleDb,
  collection: string,
  parent: ImportedTranslationParent,
  translations: ImportedTranslation[],
  options: WriteImportedEntryOptions = {},
): Promise<ImportedWriteResult[]> {
  const results: ImportedWriteResult[] = [];
  for (const translation of translations) {
    if (!translation.locale) continue;
    results.push(await writeImportedTranslation(db, collection, parent, translation, options));
  }
  return results;
}

// ============================================================================
// Retention sweep
// ============================================================================

export const DEFAULT_IMPORT_RETENTION_DAYS = 30;

/** Env override for the retention window (`SMART_IMPORTER_RETENTION_DAYS`). */
export const IMPORT_RETENTION_ENV = "SMART_IMPORTER_RETENTION_DAYS";

/** Import artifacts and the column carrying each row's age. */
export const IMPORT_ARTIFACT_COLLECTIONS = [
  { collection: "plugin_importer_ledger", timestampField: "timestamp" },
  { collection: "plugin_importer_dlq", timestampField: "timestamp" },
  { collection: "plugin_importer_audit", timestampField: "timestamp" },
  { collection: "plugin_importer_checkpoints", timestampField: "checkpointAt" },
  { collection: "plugin_importer_delta", timestampField: "updatedAt" },
] as const;

export interface RetentionSweepOptions {
  /** Rows older than this many days are removed. Default 30 (or the env override). */
  olderThanDays?: number;
  /** Report only. Default **true** — a real delete needs `dryRun: false`. */
  dryRun?: boolean;
  /** Clock injection for tests. */
  now?: number | string | Date;
  /** Restrict the sweep to these collections (default: every import artifact). */
  collections?: Array<{ collection: string; timestampField: string }>;
  db?: ImportLifecycleDb;
}

export interface RetentionSweepRow {
  collection: string;
  id: string;
  ageDays: number;
}

export interface RetentionSweepReport {
  dryRun: boolean;
  olderThanDays: number;
  /** Cutoff instant, ISO. Rows at or after it are kept. */
  cutoff: string;
  /** Rows removed (dry-run: rows that would be removed), per collection. */
  swept: Record<string, number>;
  deleted: number;
  matched: number;
  rows: RetentionSweepRow[];
  /** Collections that could not be read/deleted (missing table, adapter error). */
  errors: string[];
}

/**
 * Normalises the retention window: explicit value > env override > default.
 * Anything that is not a positive finite number falls back to the default.
 */
export function resolveRetentionDays(
  value?: number | string | null,
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): number {
  const candidates = [value, env[IMPORT_RETENTION_ENV]];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    const parsed =
      typeof candidate === "number" ? candidate : Number.parseInt(String(candidate), 10);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_IMPORT_RETENTION_DAYS;
}

/** Parses a stored timestamp; `null` when the age cannot be proven. */
export function parseArtifactTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && /^\d+(\.\d+)?$/.test(value.trim())) return asNumber;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Removes import artifacts older than the retention window.
 *
 * Dry-run by default; a row with no readable timestamp is never deleted (the age
 * is not proven). A collection that cannot be read is reported in `errors`
 * instead of aborting the sweep, so one missing table (fresh installs have no
 * delta/checkpoint tables) does not strand the rest.
 */
export async function sweepImportArtifacts(
  db: ImportLifecycleDb,
  options: RetentionSweepOptions = {},
): Promise<RetentionSweepReport> {
  const dryRun = options.dryRun !== false;
  const olderThanDays = resolveRetentionDays(options.olderThanDays);
  const nowMs =
    parseArtifactTimestamp(options.now) ?? parseArtifactTimestamp(nowISODateString()) ?? Date.now();
  const cutoffMs = nowMs - olderThanDays * DAY_MS;
  const collections = options.collections ?? IMPORT_ARTIFACT_COLLECTIONS;

  const report: RetentionSweepReport = {
    dryRun,
    olderThanDays,
    cutoff: new Date(cutoffMs).toISOString(),
    swept: {},
    deleted: 0,
    matched: 0,
    rows: [],
    errors: [],
  };

  for (const { collection, timestampField } of collections) {
    report.swept[collection] = 0;

    let rows: Array<Record<string, unknown>>;
    try {
      rows = unwrapList<Record<string, unknown>>(await db.crud.findMany(collection, {}));
    } catch (err) {
      report.errors.push(
        `${collection}: ${err instanceof Error ? err.message : String(err)} (unreadable)`,
      );
      continue;
    }

    for (const row of rows) {
      const stampedAt = parseArtifactTimestamp(row?.[timestampField]);
      if (stampedAt === null || stampedAt >= cutoffMs) continue;

      const ageDays = Math.floor((nowMs - stampedAt) / DAY_MS);
      report.matched++;
      report.swept[collection]++;
      if (report.rows.length < 100) {
        report.rows.push({ collection, id: String(row._id ?? ""), ageDays });
      }

      if (dryRun) continue;

      try {
        await db.crud.deleteMany(collection, { _id: row._id });
        report.deleted++;
      } catch (err) {
        report.swept[collection]--;
        report.errors.push(
          `${collection}/${String(row._id ?? "")}: ${err instanceof Error ? err.message : String(err)} (delete failed)`,
        );
      }
    }
  }

  return report;
}
