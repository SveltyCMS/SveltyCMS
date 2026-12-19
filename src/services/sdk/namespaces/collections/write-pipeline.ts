/**
 * @file src/services/sdk/namespaces/collections/write-pipeline.ts
 * @description
 * Write-path helpers for the collections namespace: single-pass field
 * preparation, schema lifecycle hooks, field-permission guard, and the
 * centralized widget pipeline.
 *
 * ### Features:
 * - prepareWritePayload: sanitize + constraints + stamps + strict DateTime validation
 *   (raw ISO string checked before normalization) + hooks
 * - schema hook pipeline with numeric-range gate (AppError, 400)
 * - assertWriteAllowed for non-admin/non-system writes on schemas with fields
 * - applyWidgetPipeline: collectionModelCache lookup + resilient model resolve
 *   + modifyRequest (XSS already applied in prepareWritePayload when skipSanitize)
 * - writeTouchesActiveWidgets: skip async pipeline when payload has no widget fields
 * - encryptWritePayload: AES-256-GCM field encryption for `encrypt: true` fields
 */

import {
  payloadTouchesCollectionFieldPreparation,
  prepareCollectionFields,
  type CollectionFieldPrepFlags,
} from "@src/content/content-write-prep.server";
import { applySchemaHookPipeline, type SchemaHookPipelineOptions } from "@src/content/schema-hooks";
import { modifyRequest, type EntryData } from "@utils/modify-request";
import { AppError } from "@utils/error-handling";
import {
  hasIsoDateTimePrefix,
  isISODateString,
  nowISODateString,
  toISOString,
} from "@src/utils/date";
import {
  assertWriteAllowed,
  filterWritableFields,
} from "@src/services/security/field-permission-service";
import { isAdmin } from "@src/databases/auth/constants";
import { normaliseContentStatus, StatusTypes } from "@src/content/status";
import { evaluateCondition } from "@src/widgets/desugar-field";
import { isMissingRequiredValue } from "./bulk-validation";
import { sanitizeObject } from "@utils/security/input-sanitizer";
import { safeParse } from "valibot";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { FieldInstance, Schema } from "@src/content/types";
import { collectionModelCache, getModelResilient, type SchemaHotFlags } from "./schema-store";
import {
  encryptDocumentFields,
  type FieldEncryptionContext,
} from "@utils/security/field-encryption";

/** Structural schema view accepted by the content prep/validation helpers. */
export type PrepFieldSchema = {
  fields?: Array<{
    db_fieldName: string;
    name?: string;
    type?: string;
    min?: number;
    max?: number;
    maxLength?: number;
    widget?: { Name?: string };
  }>;
};

export interface PrepareWritePayloadOptions {
  user: any;
  system?: boolean;
  operation: "create" | "update";
  tenantId: DatabaseId | null | undefined;
  /** Entry id for the update path (field-permission context). */
  entryId?: string;
  /**
   * The stored row an update is modifying. When present, the field write guard
   * rejects a read-only field only if its value actually changed (ENTRY-13),
   * instead of 403-ing because an unchanged field was echoed in the payload.
   */
  existingEntry?: Record<string, unknown>;
  /** Skip widget Valibot validation (internal/import/benchmark writes). */
  skipValidation?: boolean;
}

const SYSTEM_WRITABLE_FIELDS = new Set([
  "_id",
  "id",
  "status",
  "createdAt",
  "updatedAt",
  "createdBy",
  "updatedBy",
  "collection",
  "isDeleted",
  "locale",
  "publishedAt",
  "slug",
  "_scheduledBy",
]);

/** System-stamped metadata keys that bypass settings-driven FIELD_PERMISSIONS write allowlists. */
const SYSTEM_STAMPED_WRITE_KEYS: ReadonlySet<string> = new Set([
  "_id",
  "id",
  "tenantId",
  "createdBy",
  "createdAt",
  "updatedBy",
  "updatedAt",
  "_scheduledBy",
  "collection",
  "isDeleted",
]);

/**
 * Schema-declared field names, cached per schema object (WeakMap — never grows
 * beyond live schemas, no per-write array scan).
 */
const declaredFieldNamesCache = new WeakMap<object, Set<string>>();

function getDeclaredFieldNames(schema: Schema): Set<string> | null {
  const fields = schema.fields;
  if (!fields || fields.length === 0) return null;
  let set = declaredFieldNamesCache.get(schema as object);
  if (!set) {
    set = new Set<string>();
    for (const f of fields) {
      const n = (f as { db_fieldName?: string }).db_fieldName || (f as { name?: string }).name;
      if (n) set.add(n);
    }
    declaredFieldNamesCache.set(schema as object, set);
  }
  return set;
}

function schemaDeclaresField(schema: Schema, name: string): boolean {
  return getDeclaredFieldNames(schema)?.has(name) ?? false;
}

/** Shared FIELD_VALIDATION_ERROR factory — hoisted so writes skip a per-call closure. */
function fieldValidationError(messages: string[]): AppError {
  return new AppError(messages.join("; "), 400, "FIELD_VALIDATION_ERROR");
}

const KNOWN_STATUS_VALUES: ReadonlySet<string> = new Set(Object.values(StatusTypes));

/** True when a schema field supplies a non-empty default for `key`. */
function fieldHasDefault(schema: Schema, key: string): boolean {
  const fields = schema.fields;
  if (!fields) return false;
  for (const field of fields) {
    const name =
      (field as { db_fieldName?: string }).db_fieldName || (field as { name?: string }).name;
    if (name !== key) continue;
    return !isMissingRequiredValue((field as { default?: unknown }).default);
  }
  return false;
}

/**
 * Required fields a create payload leaves empty (honoring `showIf`/`requiredIf`
 * and schema defaults). Mirrors the publish gate so the two cannot disagree.
 */
function missingRequiredOnCreate(
  schema: Schema,
  hot: SchemaHotFlags,
  data: Record<string, unknown>,
): string[] {
  const missing: string[] = [];

  if (hot._hasRequiredFields && hot._requiredFields) {
    for (const field of hot._requiredFields) {
      if (field.showIf && !evaluateCondition(field.showIf, data)) continue;
      if (!isMissingRequiredValue(data[field.key])) continue;
      if (fieldHasDefault(schema, field.key)) continue;
      missing.push(field.name);
    }
  }

  if (hot._hasConditionallyRequiredFields && hot._conditionallyRequiredFields) {
    for (const field of hot._conditionallyRequiredFields) {
      if (field.showIf && !evaluateCondition(field.showIf, data)) continue;
      if (!evaluateCondition(field.requiredIf, data)) continue;
      if (!isMissingRequiredValue(data[field.key])) continue;
      if (fieldHasDefault(schema, field.key)) continue;
      missing.push(field.name);
    }
  }

  return missing;
}

/** Normalize and validate the publication `status` on a client write. */
function assertKnownStatus(entryData: Record<string, unknown>): void {
  if (!("status" in entryData)) return;
  const raw = entryData.status;
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "string") {
    throw fieldValidationError(["status: expected a string"]);
  }
  const normalized = normaliseContentStatus(raw);
  if (!normalized || !KNOWN_STATUS_VALUES.has(normalized)) {
    throw fieldValidationError([`status: unknown status "${raw}"`]);
  }
  entryData.status = normalized;
}

/**
 * Per-schema pre-compiled write-prep plans. All three are keyed by schema
 * identity (WeakMap — bounded by live schemas), are read-only contracts for
 * their consumers, and are constant for a schema's lifetime, so a single
 * instance is shared across every write instead of one allocation per write.
 */
const prepFlagsCache = new WeakMap<object, CollectionFieldPrepFlags>();
const numberFieldValidatorCache = new WeakMap<object, (doc: Record<string, unknown>) => string[]>();
const hookPipelineOptionsCache = new WeakMap<object, SchemaHookPipelineOptions>();

const MAX_SAFE_SQL_INT = 2_147_483_647;
const MIN_SAFE_SQL_INT = -2_147_483_648;

export type CompiledValidationPlan = (
  doc: Record<string, unknown>,
  options?: { skipFieldValidators?: boolean },
) => string[] | null;

const validationPlanCache = new WeakMap<object, CompiledValidationPlan>();

export function getOrCompileValidationPlan(
  schema: Schema,
  hot: SchemaHotFlags,
): CompiledValidationPlan {
  let plan = validationPlanCache.get(schema as object);
  if (plan) return plan;

  const fieldValidators =
    hot._hasFieldValidators && hot._fieldValidators ? hot._fieldValidators : [];
  const numberFields = hot._hasNumberFields && hot._numberFields ? hot._numberFields : [];

  if (fieldValidators.length === 0 && numberFields.length === 0) {
    plan = () => null;
    validationPlanCache.set(schema as object, plan);
    return plan;
  }

  plan = (
    doc: Record<string, unknown>,
    options?: { skipFieldValidators?: boolean },
  ): string[] | null => {
    let errors: string[] | null = null;

    // 1. Valibot field validators
    if (!options?.skipFieldValidators && fieldValidators.length > 0) {
      for (let i = 0; i < fieldValidators.length; i++) {
        const v = fieldValidators[i];
        if (!Object.hasOwn(doc, v.key)) continue;
        const parsed = safeParse(v.schema as Parameters<typeof safeParse>[0], doc[v.key]);
        if (!parsed.success) {
          (errors ??= []).push(`${v.name}: ${parsed.issues[0]?.message ?? "Invalid value"}`);
        }
      }
    }

    // 2. Numeric range & SQL safe integer bounds
    if (numberFields.length > 0) {
      for (let i = 0; i < numberFields.length; i++) {
        const field = numberFields[i];
        const value = doc[field.db_fieldName];
        if (value === undefined || value === null) continue;

        const num = Number(value);
        if (!Number.isFinite(num)) {
          (errors ??= []).push(
            `Field "${field.db_fieldName}": value "${value}" is not a valid number`,
          );
          continue;
        }

        if (field.min !== undefined && num < field.min) {
          (errors ??= []).push(
            `Field "${field.db_fieldName}": ${num} is below minimum allowed value (${field.min})`,
          );
        }
        if (field.max !== undefined && num > field.max) {
          (errors ??= []).push(
            `Field "${field.db_fieldName}": ${num} exceeds maximum allowed value (${field.max})`,
          );
        }

        if (num > MAX_SAFE_SQL_INT || num < MIN_SAFE_SQL_INT) {
          (errors ??= []).push(
            `Field "${field.db_fieldName}": ${num} is outside the safe integer range for the database (${MIN_SAFE_SQL_INT} to ${MAX_SAFE_SQL_INT})`,
          );
        }
      }
    }

    return errors;
  };

  validationPlanCache.set(schema as object, plan);
  return plan;
}

/**
 * Pre-compiled set of allowed keys for strict or pruned schemas.
 * Merges declared fields + SYSTEM_WRITABLE_FIELDS into a single frozen Set per schema.
 */
const allowedKeysCache = new WeakMap<object, Set<string>>();

function getAllowedKeys(schema: Schema): Set<string> | null {
  const declared = getDeclaredFieldNames(schema);
  if (!declared) return null;
  let allowed = allowedKeysCache.get(schema as object);
  if (!allowed) {
    allowed = new Set<string>(declared);
    for (const sysField of SYSTEM_WRITABLE_FIELDS) {
      allowed.add(sysField);
    }
    allowedKeysCache.set(schema as object, allowed);
  }
  return allowed;
}

/**
 * Single-pass write payload preparation used by create() and update():
 * (a) sanitize + constraints via prepareCollectionFields (flagged by hot flags)
 * (b) clone via `{...data}` only when the helper returned the same reference
 * (c) stamp tenantId/createdBy/createdAt (create) or updatedBy/updatedAt (update;
 *     updatedBy only when the schema declares the field)
 * (d) schema hooks via applySchemaHookPipeline with the numeric-range gate
 *     (FIELD_VALIDATION_ERROR AppError, 400) — direct gate when no hooks
 * (e) assertWriteAllowed for non-admin/non-system writes on schemas with fields
 */
export function prepareWritePayload(
  data: any,
  schema: Schema,
  hot: SchemaHotFlags,
  opts: PrepareWritePayloadOptions,
): any {
  const { user, system, operation, tenantId, entryId } = opts;

  let entryData: any;
  const mFields = PROFILE_WRITE_ENABLED ? profileMark("ns:prep:fields") : null;
  if (hot._hasSanitizableFields === true || hot._hasConstrainedFields === true) {
    // The plan is schema-cached. For a partial patch that names none of its
    // fields (for example `{ count }` on a collection with rich text), generic
    // payload sanitization below remains in force and this field-specific pass
    // cannot change the result.
    let prepFlags = prepFlagsCache.get(schema as object);
    if (!prepFlags) {
      prepFlags = {
        sanitize: hot._hasSanitizableFields,
        constraints: hot._hasConstrainedFields,
      };
      prepFlagsCache.set(schema as object, prepFlags);
    }
    entryData = payloadTouchesCollectionFieldPreparation(data, schema as PrepFieldSchema, prepFlags)
      ? prepareCollectionFields(data, schema as PrepFieldSchema, prepFlags)
      : data;
    if (entryData === data) entryData = { ...data };
  } else {
    // Fast path: no sanitizable/constrained fields → one shallow copy for the
    // stamps below. Never mutate the caller's payload (the widget pipeline and
    // adapters write through this object).
    entryData = { ...data };
  }
  mFields?.();

  // Sanitize the payload tree against XSS when sanitizable fields or extra dynamic fields exist.
  // Zero-allocation fast path returns entryData by reference when no XSS vector is present.
  const mSan = PROFILE_WRITE_ENABLED ? profileMark("ns:prep:sanitize") : null;
  if (hot._hasSanitizableFields !== false) {
    entryData = sanitizeObject(entryData);
  } else if (
    entryData &&
    typeof entryData === "object" &&
    (Object.hasOwn(entryData, "__proto__") ||
      Object.hasOwn(entryData, "constructor") ||
      Object.hasOwn(entryData, "prototype"))
  ) {
    delete entryData.__proto__;
    delete entryData.constructor;
    delete entryData.prototype;
  }
  mSan?.();

  if (!system && !opts.skipValidation) {
    // API-03 / round-1: the write boundary validates the status vocabulary and
    // enforces required fields on create (imports and system writes skip this).
    assertKnownStatus(entryData);
    if (operation === "create" && entryData.status !== StatusTypes.publish) {
      const missing = missingRequiredOnCreate(schema, hot, entryData);
      if (missing.length > 0) {
        throw fieldValidationError(missing.map((name) => `Field '${name}' is required`));
      }
    }
  }

  const mStamps = PROFILE_WRITE_ENABLED ? profileMark("ns:prep:stamps+dates+ranges") : null;

  if (operation === "create") {
    entryData.tenantId = tenantId;
    entryData.createdBy = system ? "system" : user?._id;
    entryData.createdAt = nowISODateString();
  } else {
    // `updatedBy` is stamped ONLY when the schema declares the field. An
    // undeclared stamp would land in the JSON `data` blob and force a full
    // blob rewrite (jsonb || patch + GIN + WAL + index churn) on every
    // physical-only PATCH — the measured dominator of the competitive update
    // lane's dbwrite. Audit attribution stays in audit_logs regardless.
    if (schemaDeclaresField(schema, "updatedBy")) {
      entryData.updatedBy = system ? "system" : user?._id;
    } else if ("updatedBy" in entryData) {
      // An undeclared stamp would land in the JSON blob; a client-supplied display
      // name must not become the attribution either.
      delete entryData.updatedBy;
    }
    // Client display names must not overwrite the id stamped at create.
    if ("createdBy" in entryData) delete entryData.createdBy;
    // Tenant ownership is immutable across updates on all database engines.
    if ("tenantId" in entryData) delete entryData.tenantId;
    // The scheduler refuses a publish that has no actor. Trust only this stamp.
    if ("_scheduledBy" in entryData) delete entryData._scheduledBy;
    if (entryData.status === "schedule") {
      const actor = system ? "system" : user?._id;
      if (actor) entryData._scheduledBy = actor;
    }
    entryData.updatedAt = nowISODateString();
  }

  const dateTimeFieldNames = hot._dateTimeFieldNames;
  if (dateTimeFieldNames && dateTimeFieldNames.length > 0) {
    // Date validation must see the RAW string: `toISOString()` parses
    // `2026-02-31` as March 3 (and `2025-13-01` as January 2026), so a
    // normalize-then-validate order silently accepted impossible dates. The
    // skip flags mirror the field-validation gate below so imports/benchmarks
    // (which intentionally bypass validation) keep their contract.
    const validateDates = !system && !opts.skipValidation;
    let dateErrors: string[] | null = null;
    for (let i = 0; i < dateTimeFieldNames.length; i++) {
      const name = dateTimeFieldNames[i];
      if (!Object.hasOwn(entryData, name)) continue;
      const val = entryData[name];
      if (val === undefined || val === null || val === "") continue;
      if (validateDates && typeof val === "string" && !isISODateString(val)) {
        (dateErrors ??= []).push(
          `Field "${name}": value "${val}" is not a valid ISO date (impossible calendar date or malformed input)`,
        );
        continue;
      }
      // Skip only when the value is ALREADY the canonical `toISOString()`
      // form (millisecond precision + trailing Z). A bare "…T12:00:00Z" is a
      // valid ISO timestamp but NOT the standardized .000Z contract the CMS
      // promises — normalizing it here keeps persisted dates consistent with
      // offset inputs (which are always padded to .000Z).
      if (
        typeof val === "string" &&
        val.endsWith("Z") &&
        val.includes(".") &&
        hasIsoDateTimePrefix(val)
      )
        continue;
      const normalized = toISOString(val);
      if (normalized !== val) entryData[name] = normalized;
    }
    if (dateErrors) throw fieldValidationError(dateErrors);
  }

  // 🧹 SELECTIVE DB PASSING: prune extraneous client-sent keys on strict schemas
  // or when explicitly requested, preventing unmapped fields from bloating the JSON
  // `data` column in the database.
  if (
    (schema as { strict?: boolean }).strict === true ||
    (opts as { pruneUndeclared?: boolean }).pruneUndeclared === true
  ) {
    const allowed = getAllowedKeys(schema);
    if (allowed) {
      for (const k in entryData) {
        if (!allowed.has(k)) {
          delete entryData[k];
        }
      }
    }
  }

  // Server-side validation via AOT Compiled Validation Plan (Valibot schemas + numeric bounds).
  // Compiled once per schema in WeakMap with zero array allocation on the valid hot path.
  const validationPlan = getOrCompileValidationPlan(schema, hot);
  let ranFullValidation = false;
  if (!system && !opts.skipValidation) {
    ranFullValidation = true;
    const validationErrors = validationPlan(entryData);
    if (validationErrors && validationErrors.length > 0) {
      throw fieldValidationError(validationErrors);
    }
  }

  // Enforce settings-driven FIELD_PERMISSIONS write allowlists for non-admin callers.
  // Fast-paths synchronously in O(1) with zero allocation when unconfigured.
  if (!system && !isAdmin(user) && typeof user?.role === "string" && user.role && schema.name) {
    const writeCheck = filterWritableFields(schema.name, user.role, false, entryData, {
      ...(opts.existingEntry ? { existingEntry: opts.existingEntry } : {}),
      ignoredKeys: SYSTEM_STAMPED_WRITE_KEYS,
    });
    if (writeCheck.deniedFields.length > 0) {
      throw new AppError(
        `Role '${user.role}' is not permitted to modify field(s): ${writeCheck.deniedFields.join(", ")}`,
        403,
        "FIELD_WRITE_FORBIDDEN",
      );
    }
  }

  const needsWriteGuard =
    !system &&
    !isAdmin(user) &&
    (hot._hasGuardedFields ?? true) &&
    !!schema.fields &&
    schema.fields.length > 0;

  if (hot._hasHooks && schema.hooks) {
    const hookCtx = {
      schema,
      operation,
      tenantId: tenantId as string | undefined,
      userId: user?._id as string | undefined,
    };
    let validate =
      hot._hasNumberFields && hot._numberFields
        ? numberFieldValidatorCache.get(schema as object)
        : undefined;
    if (hot._hasNumberFields && hot._numberFields && !validate) {
      validate = (doc: Record<string, unknown>) =>
        validationPlan(doc, { skipFieldValidators: true }) ?? [];
      numberFieldValidatorCache.set(schema as object, validate);
    }
    let pipelineOptions = hookPipelineOptionsCache.get(schema as object);
    if (!pipelineOptions) {
      pipelineOptions = {
        createError: fieldValidationError,
        ...(hot._hasHookFields ? { fields: schema.fields } : {}),
      };
      hookPipelineOptionsCache.set(schema as object, pipelineOptions);
    }
    const mHooks = PROFILE_WRITE_ENABLED ? profileMark("ns:prep:hooks+guard") : null;
    return applySchemaHookPipeline(
      schema.hooks,
      entryData,
      hookCtx,
      validate,
      pipelineOptions,
    ).then((prepared) => {
      if (!needsWriteGuard) {
        mHooks?.();
        return prepared;
      }
      return assertWriteAllowed(schema.fields as FieldInstance[], prepared, user, {
        collectionName: schema.name,
        ...(entryId !== undefined ? { entryId } : {}),
        ...(opts.existingEntry ? { existingEntry: opts.existingEntry } : {}),
        tenantId: tenantId ?? undefined,
      }).then(() => {
        mHooks?.();
        return prepared;
      });
    });
  }

  if (!ranFullValidation && hot._hasNumberFields && hot._numberFields) {
    const rangeErrors = validationPlan(entryData, { skipFieldValidators: true });
    if (rangeErrors && rangeErrors.length > 0) {
      throw fieldValidationError(rangeErrors);
    }
  }
  mStamps?.();

  if (needsWriteGuard) {
    const mGuard = PROFILE_WRITE_ENABLED ? profileMark("ns:prep:guard") : null;
    return assertWriteAllowed(schema.fields as FieldInstance[], entryData, user, {
      collectionName: schema.name,
      ...(entryId !== undefined ? { entryId } : {}),
      ...(opts.existingEntry ? { existingEntry: opts.existingEntry } : {}),
      tenantId: tenantId ?? undefined,
    }).then(() => {
      mGuard?.();
      return entryData;
    });
  }

  return entryData;
}

/**
 * Encrypt `encrypt: true` fields in place after sanitization/widgets and
 * before adapter persist. Returns `data` synchronously (no Promise hop) when
 * the schema has no encrypted fields — the hot path for the vast majority of
 * collections. All callers `await` it, so the contract is unchanged.
 */
export function encryptWritePayload(
  data: any,
  hot: SchemaHotFlags,
  context: FieldEncryptionContext,
): any {
  if (!hot._hasEncryptedFields || !hot._encryptedFieldNames?.length) return data;
  if (!data || typeof data !== "object") return data;
  return encryptDocumentFields(
    data as Record<string, unknown>,
    hot._encryptedFieldNames,
    context,
  ).then(() => data);
}

/**
 * True when the payload includes at least one field that still needs the
 * async widget modifyRequest pipeline (media, SEO, geo, …). DateTime is
 * excluded — it is normalized synchronously in prepareWritePayload.
 */
export function writeTouchesActiveWidgets(hot: SchemaHotFlags, data: unknown): boolean {
  const names = hot._activeWidgetFieldNames;
  if (!names || names.length === 0) return false;
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  for (let i = 0; i < names.length; i++) {
    if (Object.hasOwn(rec, names[i])) return true;
  }
  return false;
}

export interface ApplyWidgetPipelineOptions {
  dbAdapter: IDBAdapter;
  user: any;
  type: "GET" | "POST" | "PATCH";
  tenantId?: DatabaseId | null;
  collectionName?: string;
  skipValidation?: boolean;
  action?: string;
  system?: boolean;
  /** Caller already ran sanitizeObject (create/update prepareWritePayload). */
  skipSanitize?: boolean;
}

/**
 * Centralized widget pipeline shared by find/search/loadOneById/create/update/
 * bulkCreate: collectionModelCache lookup + resilient model resolve +
 * modifyRequest. POST/PATCH sanitization happens inside modifyRequest —
 * callers must not duplicate it.
 */
export async function applyWidgetPipeline(
  schema: Schema,
  dataArray: any[],
  opts: ApplyWidgetPipelineOptions,
): Promise<void> {
  let collectionModel = collectionModelCache.get(schema);
  if (!collectionModel) {
    collectionModel = await getModelResilient(opts.dbAdapter, schema);
    collectionModelCache.set(schema, collectionModel);
  }
  await modifyRequest({
    data: dataArray as unknown as EntryData[],
    fields: schema.fields as FieldInstance[],
    collection: collectionModel as any,
    user: opts.user,
    type: opts.type,
    tenantId: (opts.tenantId as string | null | undefined) ?? undefined,
    collectionName: opts.collectionName ?? schema.name,
    skipValidation: opts.skipValidation,
    action: opts.action,
    system: opts.system,
    skipSanitize: opts.skipSanitize,
  });
}
