/**
 * @file src/services/sdk/namespaces/collections/bulk-operations.ts
 * @description Bulk CRUD execution (create, update, delete, findByIds) for CollectionsNamespace.
 *
 * Features:
 * - High-throughput multi-row creation with widget pipelines and encryption
 * - Homogeneous bulk update optimization (WHERE _id IN (...) for status transitions)
 * - Per-entry bulk validation and error aggregation (assertBulkWriteValid)
 * - Single-statement bulk deletion with soft-delete/permanent support and ownership checks
 * - Raw multi-ID lookup without widget transformations (used by bulk clone/export)
 */

import { nowISODateString } from "@src/utils/date";
import { logger } from "@utils/logger";
import { AppError, raise } from "@utils/error-handling";
import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import type { Role, User } from "@src/databases/auth/types";
import { prepareCollectionFields } from "@src/content/content-write-prep.server";
import { copyDataWithFreshRowIds } from "@utils/data-utils";
import {
  getReadConstraint,
  getWriteConstraint,
  rowMatchesConstraint,
} from "@src/services/security/access-rule-service";
import { isPublishedStatus, resolvePublicationFilter } from "@utils/security/publication-policy";
import { workflowKnownAbsent } from "@src/services/background/workflow-presence";
import type {
  BaseEntity,
  DatabaseId,
  DatabaseResult,
  EntityCreate,
  IDBAdapter,
  QueryFilter,
  QueryMeta,
} from "@src/databases/db-interface";
import type { FieldInstance, Schema } from "@src/content/types";
import type { EntryData } from "@utils/modify-request";
import type { LocalApiOptions } from "../types";
import {
  assertBulkWriteValid,
  isPublishTransition,
  missingRequiredForPublish,
  type BulkEntryUpdate,
  type BulkRejection,
} from "./bulk-validation";
import { applyWidgetPipeline, encryptWritePayload, prepareWritePayload } from "./write-pipeline";
import { assertBulkSupportsJunctionFields, deleteJunctionLinksForEntry } from "./junction-fields";
import { applyOnDeleteAfterDelete, enforceOnDeleteBeforeDelete } from "./relation-integrity";
import { fieldEncryptionContext, readEncryptionContext, presentRead } from "./read-pipeline";
import { ensureSchemaHotFlags, type SchemaHotFlags } from "./schema-store";
import { shouldSkipWriteSideEffects, invalidateCache } from "./post-write";
import { getWorkflowServiceLazy, getPubSubLazy } from "./lazy-services";
import { ownershipFilter, ownerValue } from "./access-filter";
import {
  assertCollectionMatrixAllowsForActor,
  collectionMatrixDecisionForActor,
} from "./collection-permission-matrix";

export interface BulkContext {
  _dbAdapter: IDBAdapter;
  schemaOf(collectionId: string, tenantId?: DatabaseId | null): Promise<Schema>;
  getCollectionName(schemaId: string): string;
}

/** Maximum elements accepted by a single bulk write payload. */
export const MAX_BULK_BATCH_SIZE = 1_000;

function validateBulkPayloadSize(count: number, label: string): void {
  if (count > MAX_BULK_BATCH_SIZE) {
    raise(
      413,
      `Payload too large: ${label} accepts at most ${MAX_BULK_BATCH_SIZE} entries per request (received ${count}).`,
      "PAYLOAD_TOO_LARGE",
    );
  }
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown })?.then === "function";
}

function isShallowPatch(data: Record<string, unknown>): boolean {
  for (const value of Object.values(data)) {
    if (value !== null && typeof value === "object") return false;
  }
  return true;
}

function sameShallowPayload(updates: Array<{ data: Record<string, unknown> }>): boolean {
  if (updates.length <= 1) return true;
  const first = updates[0]?.data;
  if (!first || typeof first !== "object") return false;
  const keys = Object.keys(first);
  for (let i = 1; i < updates.length; i++) {
    const next = updates[i]?.data;
    if (!next || typeof next !== "object") return false;
    if (Object.keys(next).length !== keys.length) return false;
    for (const key of keys) {
      if (next[key] !== first[key]) return false;
    }
  }
  return true;
}

/**
 * Base permission for every bulk entry mutation.
 *
 * The catalog aliases the granular verbs (`collections:create` / `:update` /
 * `:delete`) onto `collections:write` — "a mutation of a collection definition
 * always requires the write gate; the granular verbs are aliases so roles never
 * hold a weaker grant". Requiring the canonical id here therefore mirrors the
 * `/api/collections` endpoint gate exactly instead of inventing a new one.
 */
export const BULK_BASE_PERMISSION = "collections:write";

export type BulkOperation = "create" | "update" | "delete";

/** One row refused by the per-item permission check. */
export interface BulkDenial {
  /** Entry id, or the payload `_id` / `#index` for a create batch. */
  id: string;
  reason: string;
}

/** Denials ride in `meta` — the only envelope field every response path keeps. */
function withBulkDenials<T>(
  result: DatabaseResult<T>,
  denied: readonly BulkDenial[],
): DatabaseResult<T> {
  if (!result.success || denied.length === 0) return result;
  const meta = { ...result.meta, denied: [...denied] } as QueryMeta;
  return { ...result, meta };
}

/**
 * Role rows the actor's grants must be evaluated against.
 *
 * `options.roles` wins (the endpoint already resolved them for its own gate);
 * otherwise the authoritative role table is read once per batch. `null` means
 * the adapter exposes no role table at all — only test doubles and partial
 * stubs do that, and there the endpoint gate stays the authority; denying on a
 * source we cannot read would 403 every non-admin write in those harnesses.
 */
async function resolveActorRoles(
  ctx: BulkContext,
  options: LocalApiOptions,
): Promise<Role[] | null> {
  const declared = Array.isArray(options.roles) ? options.roles : [];
  const supplied = declared.filter(
    (role): role is Role => Boolean(role) && typeof role === "object",
  );
  if (supplied.length > 0) return supplied;

  const auth = (ctx._dbAdapter as { auth?: { getAllRoles?: unknown } }).auth;
  if (!auth || typeof auth.getAllRoles !== "function") return null;
  try {
    const rows = await (
      auth.getAllRoles as (query: { tenantId?: DatabaseId | null }) => Promise<unknown>
    )({ tenantId: options.tenantId });
    return Array.isArray(rows) ? (rows as Role[]) : [];
  } catch (error) {
    // Fail closed: an unreadable role table is not evidence of a grant.
    logger.warn("[collections-namespace] bulk RBAC precheck: role read failed", error);
    return [];
  }
}

/**
 * BATCH PRECHECK — the actor must hold the base permission before a single row
 * is read for writing or written. Missing it refuses the whole batch with 403
 * and zero writes, instead of discovering the denial row by row.
 */
async function assertBulkBasePermission(
  ctx: BulkContext,
  operation: BulkOperation,
  options: LocalApiOptions,
): Promise<void> {
  const { user, system } = options;
  if (system || isAdmin(user)) return;
  if (!user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  const roles = await resolveActorRoles(ctx, options);
  if (roles === null) {
    logger.debug(
      `[collections-namespace] bulk ${operation} RBAC precheck skipped: adapter exposes no role table`,
    );
    return;
  }
  if (hasPermissionWithRoles(user as User, BULK_BASE_PERMISSION, roles)) return;

  throw new AppError(
    `Forbidden: bulk ${operation} requires the '${BULK_BASE_PERMISSION}' permission`,
    403,
    "FORBIDDEN",
  );
}

/**
 * The write scope one row must satisfy: the schema's declared ownership
 * (`scope: "own"`, resolved per row from the stored record) plus the
 * `ACCESS_RULES` constraint for this operation (which may itself be `$user._id`).
 */
interface BulkWriteScope {
  ownershipField: string | null;
  ownerId: string | null;
  access: Record<string, unknown> | null;
}

/**
 * Ownership is not evaluated for `create`: the row does not exist yet, and the
 * owner column is stamped by the write lane. A create batch is instead checked
 * against the explicit `ACCESS_RULES[collection][role].create` rule.
 */
function resolveBulkWriteScope(
  schema: Schema,
  operation: BulkOperation,
  user: unknown,
  system: boolean | undefined,
  tenantId: DatabaseId | null | undefined,
): BulkWriteScope {
  const ownership = operation === "create" ? false : ownershipFilter(schema, user, system);
  const field = ownership ? (Object.keys(ownership)[0] ?? "") : "";
  const access = getWriteConstraint(schema.name || String(schema._id), operation, {
    user: user as { _id?: unknown; role?: unknown } | null | undefined,
    role: (user as { role?: string } | undefined)?.role,
    tenantId: tenantId ? String(tenantId) : null,
  });
  return {
    ownershipField: field || null,
    ownerId: field && ownership ? String(ownership[field]) : null,
    access,
  };
}

function hasWriteScope(scope: BulkWriteScope): boolean {
  return scope.ownershipField !== null || scope.access !== null;
}

/** `null` = allowed; otherwise the reason this row is skipped. */
function writeDenialReason(scope: BulkWriteScope, row: unknown, id: string): string | null {
  if (!row || typeof row !== "object") return `Entry '${id}' not found`;
  if (scope.ownershipField) {
    const value = ownerValue(row, scope.ownershipField);
    if (value === undefined || value === null || String(value) !== scope.ownerId) {
      return `Entry '${id}' is not owned by the caller (${scope.ownershipField})`;
    }
  }
  if (scope.access && !rowMatchesConstraint(row, scope.access)) {
    return `Entry '${id}' is outside the caller's row access rule`;
  }
  return null;
}

/** One `WHERE _id IN (...)` read for the ids a bulk write is about to touch. */
async function loadRowsById(
  ctx: BulkContext,
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  ids: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
  const rows = new Map<string, Record<string, unknown>>();
  if (ids.length === 0) return rows;
  const found = await ctx._dbAdapter.crud.findByIds(
    ctx.getCollectionName(schema._id as string),
    ids as DatabaseId[],
    { tenantId: tenantId as DatabaseId, limit: ids.length },
  );
  if (found?.success && Array.isArray(found.data)) {
    for (const row of found.data as Array<{ _id?: unknown }>) {
      if (row && row._id !== undefined) rows.set(String(row._id), row as Record<string, unknown>);
    }
  }
  return rows;
}

/** Stored rows for the publish gate, keyed by id — one query for the batch. */
async function loadBulkGateRows(
  ctx: BulkContext,
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  updates: readonly BulkEntryUpdate[],
): Promise<Map<string, Record<string, unknown>>> {
  const rows = new Map<string, Record<string, unknown>>();
  const found = await ctx._dbAdapter.crud.findByIds(
    ctx.getCollectionName(schema._id as string),
    updates.map((u) => u.id as DatabaseId),
    { tenantId: tenantId as DatabaseId, limit: updates.length },
  );
  if (found?.success && Array.isArray(found.data)) {
    for (const row of found.data as Array<{ _id?: unknown }>) {
      if (row && row._id !== undefined) {
        rows.set(String(row._id), row as Record<string, unknown>);
      }
    }
  }
  return rows;
}

/**
 * Per-entry gates for `bulkUpdate`, mirroring `update()`: payload preparation
 * and publish validation against stored rows.
 */
export async function collectBulkRejections(
  ctx: BulkContext,
  schema: Schema,
  hot: SchemaHotFlags,
  updates: readonly BulkEntryUpdate[],
  execCtx: {
    user: unknown;
    system?: boolean;
    tenantId: DatabaseId | null | undefined;
    options: LocalApiOptions;
  },
  out: BulkRejection[],
): Promise<void> {
  const { user, system, tenantId, options } = execCtx;
  const publishing = updates.some((u) => isPublishTransition(u.data));
  const collectionId = String(schema._id ?? "");

  // Bulk publishing must pass the same review gate as a single update. The presence
  // note keeps collections without a workflow off the import and off the query path.
  const gatePossible =
    publishing &&
    !system &&
    !options.skipValidation &&
    !workflowKnownAbsent(collectionId, tenantId as string | undefined);
  const workflowService = gatePossible ? await getWorkflowServiceLazy() : undefined;

  let existing: Map<string, Record<string, unknown>> | undefined;
  if (publishing && (hot._hasRequiredFields || hot._hasConditionallyRequiredFields)) {
    existing = await loadBulkGateRows(ctx, schema, tenantId, updates);
  }

  for (let i = 0; i < updates.length; i++) {
    const row = updates[i];
    const payload = (row.data ?? {}) as Record<string, unknown>;
    try {
      const prepared = prepareWritePayload(payload, schema, hot, {
        user,
        system,
        operation: "update",
        tenantId,
        entryId: row.id,
        skipValidation: options.skipValidation,
      });
      if (isThenable(prepared)) await prepared;
    } catch (err) {
      out.push({
        id: row.id,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!publishing) continue;
    const stored = existing?.get(row.id);
    const merged = stored ? { ...stored, ...payload } : payload;
    const missing = missingRequiredForPublish(hot, merged);
    if (missing.length > 0) {
      out.push({
        id: row.id,
        message: missing.map((f) => `Field '${f}' is required when publishing`).join("; "),
      });
      continue;
    }

    if (workflowService && isPublishTransition(payload)) {
      try {
        await workflowService.assertPublishAllowed(
          collectionId,
          tenantId as string | undefined,
          user as never,
          row.id,
        );
      } catch (err) {
        out.push({
          id: row.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/**
 * High-throughput multi-row insertion.
 */
export async function executeBulkCreate(
  ctx: BulkContext,
  collectionId: string,
  data: unknown[],
  options: LocalApiOptions = {},
): Promise<DatabaseResult<unknown[]>> {
  validateBulkPayloadSize(data.length, "bulkCreate");
  const { user, tenantId, system } = options;
  if (!user && !system) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  // Nothing is read for writing and nothing is written when the batch-level
  // permission is missing — the refusal precedes the schema load.
  await assertBulkBasePermission(ctx, "create", options);
  const schema = await ctx.schemaOf(collectionId, tenantId);
  if (!system) {
    assertCollectionMatrixAllowsForActor(
      schema.permissions,
      { user, roles: options.roles, system },
      "create",
      collectionId,
    );
  }
  const hot = ensureSchemaHotFlags(schema);
  assertBulkSupportsJunctionFields(schema, data, "create");

  const effectiveUser = system ? { _id: "system", role: "admin", isAdmin: true } : user;

  // Bulk CREATE publishing used to insert `status: "publish"` rows with no
  // approval check at all — the same gate as a single create applies here, and
  // a gated collection rejects the batch before anything is written.
  const publishesInBatch =
    !system &&
    Array.isArray(data) &&
    data.some((item) => item && typeof item === "object" && isPublishTransition(item));
  if (
    publishesInBatch &&
    !isAdmin(user) &&
    !workflowKnownAbsent(String(schema._id ?? collectionId), tenantId as string | undefined)
  ) {
    const workflowService = await getWorkflowServiceLazy();
    for (const item of data) {
      if (item && typeof item === "object" && isPublishTransition(item)) {
        await workflowService.assertPublishAllowed(
          String(schema._id ?? collectionId),
          (tenantId as string | undefined) ?? undefined,
          user as never,
        );
      }
    }
  }

  if (
    !system &&
    !isAdmin(user) &&
    (hot._hasGuardedFields ?? true) &&
    schema.fields &&
    schema.fields.length > 0
  ) {
    const { assertWriteAllowed } = await import("@src/services/security/field-permission-service");
    for (const item of data) {
      if (item && typeof item === "object") {
        await assertWriteAllowed(
          schema.fields as FieldInstance[],
          item as Record<string, unknown>,
          user,
          {
            collectionName: schema.name,
            tenantId: tenantId ?? undefined,
          },
        );
      }
    }
  }

  const now = nowISODateString();
  const createdBy = effectiveUser?._id;

  const entries: EntryData[] = data.map((item) => {
    let doc = item;
    if (doc && typeof doc === "object") {
      if (hot._hasConstrainedFields) {
        doc = prepareCollectionFields(
          doc as Record<string, unknown>,
          schema as Parameters<typeof prepareCollectionFields>[1],
          { constraints: true },
        );
      }
      return {
        ...(doc as Record<string, unknown>),
        tenantId,
        createdBy,
        createdAt: (doc as { createdAt?: string }).createdAt || now,
      } as EntryData;
    }
    return doc as EntryData;
  });

  // PER-ITEM gate: a row the caller may not create (ACCESS_RULES create rule)
  // is reported and skipped; the rest of the batch is still written.
  const createScope = resolveBulkWriteScope(schema, "create", user, system, tenantId);
  const denials: BulkDenial[] = [];
  let writableEntries = entries;
  if (createScope.access && entries.length > 0) {
    writableEntries = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as unknown as Record<string, unknown>;
      const entryId = String(entry?._id ?? `#${i}`);
      const reason = writeDenialReason(createScope, entry, entryId);
      if (reason) denials.push({ id: entryId, reason });
      else writableEntries.push(entries[i]);
    }
    if (writableEntries.length === 0) {
      // Zero writes: nothing survives the per-item check.
      return withBulkDenials({ success: true, data: [] as unknown[] }, denials);
    }
  }

  if (hot._hasActiveWidgets) {
    await applyWidgetPipeline(schema, writableEntries, {
      dbAdapter: ctx._dbAdapter,
      user: effectiveUser,
      type: "POST",
      tenantId,
      collectionName: schema.name,
      skipValidation: options.skipValidation,
      action: "bulkCreate",
      system,
    });
  }

  if (hot._hasEncryptedFields) {
    const encCtx = fieldEncryptionContext(schema, tenantId);
    for (let i = 0; i < writableEntries.length; i++) {
      await encryptWritePayload(writableEntries[i], hot, encCtx);
    }
  }

  let result: DatabaseResult<unknown[]>;
  const bulkOptions = { tenantId, ...options };
  if (ctx._dbAdapter.batch && typeof ctx._dbAdapter.batch.bulkInsert === "function") {
    result = (await ctx._dbAdapter.batch.bulkInsert(
      ctx.getCollectionName(schema._id as string),
      writableEntries as EntityCreate<BaseEntity>[],
      bulkOptions,
    )) as DatabaseResult<unknown[]>;
  } else if (ctx._dbAdapter.crud && typeof ctx._dbAdapter.crud.insertMany === "function") {
    result = (await ctx._dbAdapter.crud.insertMany(
      ctx.getCollectionName(schema._id as string),
      writableEntries as EntityCreate<BaseEntity>[],
      bulkOptions,
    )) as DatabaseResult<unknown[]>;
  } else {
    throw new Error("Adapter does not support bulk operations.");
  }

  if (result.success && !shouldSkipWriteSideEffects(options)) {
    if (!workflowKnownAbsent(schema._id as string, tenantId as string | undefined)) {
      try {
        const workflowService = await getWorkflowServiceLazy();
        const resultsData = Array.isArray(result.data)
          ? (result.data as Array<{ _id?: string }>)
          : [];
        const insertedIds = resultsData.map((d) => String(d._id ?? "")).filter(Boolean);
        await workflowService.bulkInitializeWorkflow(
          insertedIds,
          schema._id as string,
          tenantId as string,
        );
      } catch (error) {
        logger.debug("[collections-namespace] suppressed error", error);
      }
    }

    invalidateCache(schema, tenantId);
    try {
      const pubSub = await getPubSubLazy();
      pubSub.publish("entryUpdated", {
        collection: schema.name || (schema._id as string),
        id: "bulk",
        action: "bulkCreate",
        data: { count: writableEntries.length },
        timestamp: nowISODateString(),
        tenantId,
        user,
      });
    } catch (error) {
      logger.debug("[collections-namespace] suppressed error", error);
    }
  }

  return withBulkDenials(result, denials);
}

/**
 * Multi-row update with per-entry validation and homogenous batch optimization.
 */
export async function executeBulkUpdate(
  ctx: BulkContext,
  collectionId: string,
  updates: Array<{ id: string; data: Record<string, unknown> }>,
  options: LocalApiOptions = {},
): Promise<DatabaseResult<{ modifiedCount: number }>> {
  validateBulkPayloadSize(updates.length, "bulkUpdate");
  const { user, tenantId, system } = options;
  if (!user && !system) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  await assertBulkBasePermission(ctx, "update", options);
  const schema = await ctx.schemaOf(collectionId, tenantId);
  if (!system) {
    assertCollectionMatrixAllowsForActor(
      schema.permissions,
      { user, roles: options.roles, system },
      "update",
      collectionId,
    );
  }
  const hot = ensureSchemaHotFlags(schema);
  assertBulkSupportsJunctionFields(
    schema,
    updates.map((update) => update.data),
    "update",
  );

  const scope = ownershipFilter(schema, user, system);
  if (scope === null) throw new AppError("Entry not found", 404, "NOT_FOUND");

  // PER-ITEM gate. The owner of each row is resolved with ONE `findByIds`, so
  // an ownership scope ("own") and an `$user._id` access rule are evaluated
  // against the stored record — not the payload. A refused row is reported and
  // skipped; the survivors are the only ids that reach the adapter.
  const writeScope = resolveBulkWriteScope(schema, "update", user, system, tenantId);
  const denials: BulkDenial[] = [];
  let writable = updates;
  if (hasWriteScope(writeScope) && updates.length > 0) {
    const rows = await loadRowsById(
      ctx,
      schema,
      tenantId,
      updates.map((u) => String(u.id)),
    );
    writable = [];
    for (const update of updates) {
      const id = String(update.id);
      const reason = writeDenialReason(writeScope, rows.get(id), id);
      if (reason) denials.push({ id, reason });
      else writable.push(update);
    }
    if (writable.length === 0) {
      // Every row was refused: this must not touch the adapter at all.
      return withBulkDenials({ success: true, data: { modifiedCount: 0 } }, denials);
    }
  }

  if (
    !system &&
    !isAdmin(user) &&
    (hot._hasGuardedFields ?? true) &&
    schema.fields &&
    schema.fields.length > 0
  ) {
    const { assertWriteAllowed } = await import("@src/services/security/field-permission-service");
    for (const u of writable) {
      await assertWriteAllowed(
        schema.fields as FieldInstance[],
        (u.data ?? {}) as Record<string, unknown>,
        user,
        {
          collectionName: schema.name,
          entryId: u.id,
          tenantId: tenantId ?? undefined,
        },
      );
    }
  }

  const rejections: BulkRejection[] = [];
  if (writable.length > 0) {
    await collectBulkRejections(
      ctx,
      schema,
      hot,
      writable,
      { user, system, tenantId, options },
      rejections,
    );
  }
  assertBulkWriteValid(rejections, writable.length);

  const now = nowISODateString();
  const encCtx = hot._hasEncryptedFields ? fieldEncryptionContext(schema, tenantId) : undefined;
  const schemaHasUpdatedByField = (schema.fields ?? []).some(
    (f) => (f as { db_fieldName?: string }).db_fieldName === "updatedBy",
  );

  const formattedUpdates: Array<{ id: DatabaseId; data: Record<string, unknown> }> = [];
  for (const u of writable) {
    const raw = (u.data ?? {}) as Record<string, unknown>;
    const patched = isShallowPatch(raw)
      ? { ...raw }
      : (copyDataWithFreshRowIds(raw) as Record<string, unknown>);
    delete patched.tenantId;
    delete patched.createdBy;
    delete patched._scheduledBy;
    const data = {
      ...patched,
      ...(schemaHasUpdatedByField ? { updatedBy: user?._id } : {}),
      updatedAt: now,
    };
    if (encCtx) {
      const encrypted = encryptWritePayload(data, hot, encCtx);
      if (isThenable(encrypted)) await encrypted;
    }
    formattedUpdates.push({
      id: u.id as DatabaseId,
      data,
    });
  }

  const table = ctx.getCollectionName(schema._id as string);
  let result: DatabaseResult<{ modifiedCount: number }>;

  if (formattedUpdates.length > 0 && sameShallowPayload(formattedUpdates)) {
    result = await ctx._dbAdapter.crud.updateMany(
      table,
      { _id: { $in: formattedUpdates.map((u) => u.id) } } as QueryFilter<BaseEntity>,
      formattedUpdates[0].data as Partial<BaseEntity>,
      { tenantId: tenantId as DatabaseId },
    );
  } else {
    result = await ctx._dbAdapter.batch.bulkUpdate(table, formattedUpdates, {
      tenantId: tenantId as DatabaseId,
    });
  }

  if (result.success && !shouldSkipWriteSideEffects(options)) {
    invalidateCache(schema, tenantId, {
      writtenIds: formattedUpdates.map((u) => String(u.id)),
    });
  }

  return withBulkDenials(result, denials);
}

/**
 * Multi-row delete with authorization, soft-delete, and permanent purge support.
 */
export async function executeBulkDelete(
  ctx: BulkContext,
  collectionId: string,
  ids: string[],
  options: LocalApiOptions & { permanent?: boolean } = {},
): Promise<DatabaseResult<{ deletedCount: number }>> {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError("entryIds[] is required for bulk delete", 400);
  }
  validateBulkPayloadSize(ids.length, "bulkDelete");
  const { user, tenantId } = options;
  if (!user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  await assertBulkBasePermission(ctx, "delete", options);
  const schema = await ctx.schemaOf(collectionId, tenantId);
  if (!options.system) {
    assertCollectionMatrixAllowsForActor(
      schema.permissions,
      { user, roles: options.roles, system: options.system },
      "delete",
      collectionId,
    );
  }
  if (schema?.disableBulkDelete) {
    throw new AppError(
      `Bulk delete is disabled for collection "${schema.name || collectionId}"`,
      403,
      "BULK_DELETE_DISABLED",
    );
  }

  const scope = ownershipFilter(schema, user, options.system);
  if (scope === null) throw new AppError("Entry not found", 404, "NOT_FOUND");

  // PER-ITEM gate — same rule as bulkUpdate: the stored owner decides, refused
  // ids are reported in `meta.denied` and never reach `deleteMany`.
  const writeScope = resolveBulkWriteScope(schema, "delete", user, options.system, tenantId);
  const denials: BulkDenial[] = [];
  let deletable = ids;
  if (hasWriteScope(writeScope)) {
    const rows = await loadRowsById(ctx, schema, tenantId, ids);
    deletable = [];
    for (const id of ids) {
      const entryId = String(id);
      const reason = writeDenialReason(writeScope, rows.get(entryId), entryId);
      if (reason) denials.push({ id: entryId, reason });
      else deletable.push(id);
    }
    if (deletable.length === 0) {
      // Nothing the caller may delete: zero writes.
      return withBulkDenials({ success: true, data: { deletedCount: 0 } }, denials);
    }
  }

  let inboundRules: Awaited<ReturnType<typeof enforceOnDeleteBeforeDelete>> = [];
  for (const id of deletable) {
    inboundRules = await enforceOnDeleteBeforeDelete({
      adapter: ctx._dbAdapter,
      targetSchema: schema,
      entryId: id,
      getCollectionName: (colId) => ctx.getCollectionName(colId),
      tenantId,
    });
  }

  const result = await ctx._dbAdapter.crud.deleteMany(
    ctx.getCollectionName(schema._id as string),
    { _id: { $in: deletable as DatabaseId[] } } as QueryFilter<BaseEntity>,
    {
      tenantId: tenantId as DatabaseId,
      userId: user?._id as DatabaseId,
      permanent: options.permanent === true,
    },
  );

  if (result.success && !shouldSkipWriteSideEffects(options)) {
    invalidateCache(schema, tenantId, { writtenIds: deletable });
  }

  if (result.success) {
    for (const id of deletable) {
      await deleteJunctionLinksForEntry(ctx._dbAdapter, schema, id, tenantId);
      await applyOnDeleteAfterDelete({
        adapter: ctx._dbAdapter,
        targetSchema: schema,
        entryId: id,
        getCollectionName: (colId) => ctx.getCollectionName(colId),
        tenantId,
        permanent: options.permanent === true,
        rules: inboundRules,
      });
    }
  }

  return withBulkDenials(result, denials);
}

/**
 * Raw id lookup — one `WHERE _id IN (...)` query without widget modifyRequest.
 */
export async function executeFindByIds(
  ctx: BulkContext,
  collectionId: string,
  ids: string[],
  options: LocalApiOptions = {},
): Promise<{ success: boolean; data: unknown[]; total?: number; message?: string }> {
  if (!ids.length) return { success: true, data: [] };
  const { tenantId } = options;
  const schema = await ctx.schemaOf(collectionId, tenantId);

  let ownFilter: Record<string, unknown> | false | null = false;
  let readConstraint: Record<string, unknown> | null = null;
  let publicationFilter: "published" | "draft" | "all" = "all";

  if (!options.system) {
    if (
      collectionMatrixDecisionForActor(
        schema.permissions,
        { user: options.user, roles: options.roles, system: options.system },
        "read",
      ) === "deny"
    ) {
      return { success: true, data: [] };
    }

    ownFilter = ownershipFilter(schema, options.user, options.system);
    if (ownFilter === null) {
      return { success: true, data: [] };
    }

    const userRole = (options.user as { role?: unknown } | null | undefined)?.role;
    readConstraint = getReadConstraint(schema.name || String(schema._id), {
      user: options.user as { _id?: unknown; role?: unknown } | null | undefined,
      role: typeof userRole === "string" ? userRole : undefined,
      tenantId: tenantId ? String(tenantId) : null,
    });

    publicationFilter = resolvePublicationFilter(
      { user: options.user, roles: options.roles, system: options.system },
      null,
    );
  }

  const result = await ctx._dbAdapter.crud.findByIds(
    ctx.getCollectionName(schema._id as string),
    ids as DatabaseId[],
    { tenantId: tenantId as DatabaseId, limit: ids.length },
  );
  let envelope: { success: boolean; data: unknown[]; total?: number; message?: string } =
    result?.success
      ? (result as { success: boolean; data: unknown[]; total?: number; message?: string })
      : { success: false, data: [], message: (result as { message?: string })?.message };

  if (!options.system && envelope.success && Array.isArray(envelope.data)) {
    const ownerEntry = ownFilter ? Object.entries(ownFilter)[0] : null;
    const filtered = envelope.data.filter((row) => {
      if (!row || typeof row !== "object") return false;
      if (ownerEntry) {
        const [field, expectedOwner] = ownerEntry;
        const actualOwner = ownerValue(row, field);
        if (
          actualOwner === undefined ||
          actualOwner === null ||
          String(actualOwner) !== String(expectedOwner)
        ) {
          return false;
        }
      }
      if (readConstraint && !rowMatchesConstraint(row as Record<string, unknown>, readConstraint)) {
        return false;
      }
      if (publicationFilter === "published" && !isPublishedStatus(row)) {
        return false;
      }
      if (publicationFilter === "draft" && isPublishedStatus(row)) {
        return false;
      }
      return true;
    });
    envelope = { ...envelope, data: filtered, total: filtered.length };
  }

  const hot = ensureSchemaHotFlags(schema);
  return presentRead(
    envelope,
    schema,
    hot,
    readEncryptionContext(schema, tenantId, hot),
    options.user,
    options.system,
  ) as { success: boolean; data: unknown[]; total?: number; message?: string };
}
