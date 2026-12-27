/**
 * @file src/databases/core/sql-write.ts
 * @description SQL write pipelines shared by the SQLite, MariaDB and PostgreSQL
 * adapters: value preparation, JSON partial-update merges, upserts and atomic
 * increments.
 *
 * ### Features:
 * - Column date coercion, JSON data payload extraction, timestamp handling, and
 *   sparse insert-row reconstruction (`prepareSqlValues`, `synthesizeSqlInsertRow`)
 * - Pre-computed per-table date-column resolution and insert defaults
 * - RFC 7396 hydration / shallow JS merging when SQL operators cannot express a patch
 * - Zero-read dialect JSON merge expressions (PostgreSQL `jsonb ||`, SQLite
 *   `json_patch`, MariaDB `JSON_MERGE_PATCH`) and lost-update-free key-level updates
 * - Single-record and batch upserts via `ON CONFLICT` / `ON DUPLICATE KEY` with
 *   tenant-isolated conflict updates and find-then-insert fallback
 * - Cross-dialect `atomicIncrement()` orchestration (`$inc`) with identifier and
 *   finite-delta guards
 */

import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseResult,
  DatabaseId,
  EntityCreate,
  EntityUpdate,
  QueryFilter,
} from "../db-interface";
import { getTableColumns, getTableName, sql, type SQL, type Table, type Column } from "drizzle-orm";
import { hasIsoDateTimePrefix } from "@src/utils/date";
import { executeWrite } from "./drizzle-sql-helpers";
import {
  assertFiniteAmount,
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertArrayDatesToISO,
  convertDatesToISO,
  convertIsoDatesForDrizzleWrite,
  convertISOToDates,
  getTenantCondition,
  shouldBypassTenantCheck,
} from "./relational-utils";
import {
  clearJsonDataPatch,
  extractPkConflictId,
  getJsonDataPatch,
  jsonPatchNeedsJsMerge,
  setJsonDataPatch,
} from "./query-primitives";

// ─── Value preparation ───
// ---------------------------------------------------------------------------
// Pure value-preparation primitives (shared by every SQL dialect)
// ---------------------------------------------------------------------------

/** Physical column metadata used by the date-column heuristics. */
interface DateColumnMetadata {
  dataType?: unknown;
  columnType?: unknown;
  config?: {
    dataType?: unknown;
    columnType?: unknown;
  } | null;
}

/** One client-side default to apply when an INSERT omits the column. */
export interface InsertDefaultEntry {
  name: string;
  def?: unknown;
  isBooleanDef?: boolean;
  defaultFn?: () => unknown;
  isTimestamp?: boolean;
}

/**
 * True when the column name is one of the always-temporal pair or carries a
 * date/time-looking suffix (`createdAt`, `publishDate`, `startTime`, …).
 */
export function isDateLikeColumnName(name: string): boolean {
  return (
    name === "createdAt" ||
    name === "updatedAt" ||
    name.includes("Date") ||
    name.includes("date") ||
    name.includes("At") ||
    name.includes("Time") ||
    name.includes("time")
  );
}

/**
 * The historical per-key date predicate: `createdAt`/`updatedAt` always count,
 * everything else only when the name looks temporal AND the column metadata
 * says date/timestamp. Preserved exactly so writes do not start coercing TEXT
 * columns that merely end in `Date`/`At`.
 */
export function isDateColumnKey(name: string, column: unknown): boolean {
  const isSpecialTimestamp = name === "createdAt" || name === "updatedAt";
  if (isSpecialTimestamp) return true;
  if (!isDateLikeColumnName(name)) return false;
  const col = column as DateColumnMetadata | null | undefined;
  return Boolean(
    col?.dataType === "date" ||
    (col?.columnType && String(col.columnType).includes("Timestamp")) ||
    col?.config?.dataType === "date" ||
    (col?.config?.columnType && String(col.config.columnType).includes("Timestamp")),
  );
}

/**
 * Date-column key set for a table def, evaluated once per table instead of per
 * key per write. The caller caches the result; this function is pure.
 */
export function collectDateColumnKeys(schemaCols: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  for (const name in schemaCols) {
    if (!Object.hasOwn(schemaCols, name)) continue;
    if (isDateColumnKey(name, schemaCols[name])) keys.add(name);
  }
  return keys;
}

/**
 * Coerce a caller-supplied temporal value to the dialect's bind shape:
 *
 * - `persistTimestampsAsDate` engines (SQLite) store `Date` objects, so numeric
 *   epochs and ISO strings are converted to `Date`.
 * - ISO-bind engines (PostgreSQL) store text, so `Date` instances and numeric
 *   epochs become ISO strings.
 *
 * Unrecognized values are returned unchanged.
 */
export function coerceDateBindValue(value: unknown, persistTimestampsAsDate: boolean): unknown {
  if (persistTimestampsAsDate) {
    if (typeof value === "number" && value > 0) return new Date(value);
    if (typeof value === "string" && hasIsoDateTimePrefix(value)) {
      const ts = Date.parse(value);
      if (!Number.isNaN(ts)) return new Date(ts);
    }
    return value;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === "number" && value > 0) return new Date(value).toISOString();
  return value;
}

/** Objects (but never `null` or `Date`) must be JSON-serialized for TEXT columns. */
export function isJsonSerializableValue(value: unknown): boolean {
  return typeof value === "object" && value !== null && !(value instanceof Date);
}

/**
 * Build the insert-default plan for a table's column map. Cached by the
 * adapter in a `WeakMap` keyed on the column object.
 */
export function buildInsertDefaultsPlan(tableCols: Record<string, unknown>): InsertDefaultEntry[] {
  const plan: InsertDefaultEntry[] = [];
  for (const name in tableCols) {
    if (!Object.hasOwn(tableCols, name)) continue;
    const col = tableCols[name] as {
      default?: unknown;
      defaultFn?: () => unknown;
    };
    const def = col.default;
    const isTimestamp = name === "createdAt" || name === "updatedAt";
    if (
      def !== undefined &&
      (typeof def !== "object" || Object.getPrototypeOf(def) === Object.prototype)
    ) {
      plan.push({
        name,
        def,
        isBooleanDef: typeof def === "boolean",
      });
    } else if (typeof col.defaultFn === "function") {
      plan.push({
        name,
        defaultFn: col.defaultFn,
      });
    } else if (isTimestamp) {
      plan.push({
        name,
        isTimestamp: true,
      });
    }
  }
  return plan;
}

/**
 * Apply a plan to prepared values, leaving columns with neither a value nor a
 * default out of the INSERT entirely (DB DEFAULT applies). `stamp` is called
 * lazily and at most once for the `createdAt`/`updatedAt` pair.
 */
export function applyInsertDefaults(
  values: Record<string, unknown>,
  plan: readonly InsertDefaultEntry[],
  stamp: () => Date | string,
  opts?: { intBooleans?: boolean; inPlace?: boolean },
): Record<string, unknown> {
  const result: Record<string, unknown> = opts?.inPlace ? values : { ...values };
  let stamped: Date | string | undefined;
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    const name = item.name;
    if (result[name] !== undefined) continue;

    if (item.isTimestamp) {
      result[name] = stamped ??= stamp();
    } else if (item.defaultFn) {
      result[name] = item.defaultFn();
    } else if (item.def !== undefined) {
      result[name] = opts?.intBooleans && item.isBooleanDef ? (item.def ? 1 : 0) : item.def;
    }
  }
  return result;
}

/**
 * Structural contract required by the value preparation pipeline.
 */
export interface SqlValuesContext {
  readonly persistTimestampsAsDate: boolean;
  readonly shouldJsonSerializeInPrepare: boolean;
  readonly convertDatesOptions: Record<string, any>;
  getTableColumnsCache(): Map<any, Record<string, any>>;
  getDateKeyCache(): WeakMap<object, Set<string>>;
  getInsertDefaultsPlanCache(): WeakMap<object, InsertDefaultEntry[]>;
  getColumn(table: any, name: string): any;
  writeNow(): Date | string;
}

/**
 * Date-column key set for a table def — mirrors the original per-key
 * predicate exactly (createdAt/updatedAt always; name-suffix heuristic AND
 * date/timestamp column metadata otherwise) but evaluated ONCE per table def
 * instead of per key per write.
 */
export function getSqlDateColumnKeys(
  ctx: SqlValuesContext,
  schemaCols: Record<string, any>,
): Set<string> {
  const cache = ctx.getDateKeyCache();
  let keys = cache.get(schemaCols);
  if (keys) return keys;

  keys = collectDateColumnKeys(schemaCols);
  cache.set(schemaCols, keys);
  return keys;
}

/**
 * Retrieve or build the insert defaults execution plan for a table's columns.
 */
export function getSqlInsertDefaultsPlan(
  ctx: SqlValuesContext,
  tableCols: Record<string, any>,
): InsertDefaultEntry[] {
  const cache = ctx.getInsertDefaultsPlanCache();
  let plan = cache.get(tableCols);
  if (plan) return plan;

  plan = buildInsertDefaultsPlan(tableCols);
  cache.set(tableCols, plan);
  return plan;
}

/**
 * Reconstruct the inserted row from prepared values + column defaults.
 * Sparse: omit columns with neither a value nor a client-side default so
 * the INSERT lists only bound params.
 */
export function synthesizeSqlInsertRow(
  ctx: SqlValuesContext,
  table: any,
  values: Record<string, any>,
  opts?: { intBooleans?: boolean },
): Record<string, any> {
  const colsCache = ctx.getTableColumnsCache();
  const cached = colsCache.get(table);
  const tableCols = cached ?? getTableColumns(table);
  if (!cached && tableCols) colsCache.set(table, tableCols as any);
  if (!tableCols) return { ...values };

  const plan = getSqlInsertDefaultsPlan(ctx, tableCols);
  let now: Date | string | undefined;
  return applyInsertDefaults(values, plan, () => (now ??= ctx.writeNow()), {
    ...opts,
    inPlace: true,
  });
}

/**
 * Prepare values for SQL write operations. Handles date coercions, physical vs JSON
 * data blob separation, timestamps, and tenant immutability.
 */
export function prepareSqlValues(
  ctx: SqlValuesContext,
  table: any,
  data: any,
  id: any,
  now: Date | string,
  options: any,
  isUpdateOverride = false,
): any {
  const isUpdate =
    isUpdateOverride || options?.isUpdate === true || options?.operation === "update";
  const values: any = {};
  if (id && !isUpdate) {
    values._id = id;
  }

  const colsCache = ctx.getTableColumnsCache();
  let schemaCols: Record<string, any> | undefined = colsCache.get(table);
  if (!schemaCols) {
    try {
      const resolvedCols = getTableColumns(table);
      if (resolvedCols && Object.keys(resolvedCols).length > 0) {
        schemaCols = resolvedCols as any;
        colsCache.set(table, schemaCols!);
      }
    } catch {
      /* safe fallback */
    }
  }

  const dateKeys = schemaCols ? getSqlDateColumnKeys(ctx, schemaCols) : null;
  const hasDataCol = schemaCols ? schemaCols["data"] : ctx.getColumn(table, "data");
  let dynamicData: Record<string, unknown> | null = null;
  let hasDynamicKeys = false;

  for (const k in data) {
    if (!Object.hasOwn(data, k)) continue;
    if (k === "_id" || k === "id") continue;
    if (isUpdate && k === "createdAt") continue;
    if (isUpdate && k === "tenantId" && !shouldBypassTenantCheck(options)) continue;

    const isPhysical = schemaCols ? schemaCols[k] : ctx.getColumn(table, k);

    if (isPhysical) {
      if (data[k] !== undefined) {
        let val = data[k];
        let isDateColumn = false;
        if (dateKeys) {
          isDateColumn = dateKeys.has(k);
        } else {
          isDateColumn = isDateColumnKey(k, isPhysical);
        }

        if (isDateColumn) {
          val = coerceDateBindValue(val, ctx.persistTimestampsAsDate);
        } else if (ctx.shouldJsonSerializeInPrepare && isJsonSerializableValue(val)) {
          val = JSON.stringify(val);
        }
        values[k] = val;
      }
    } else if (hasDataCol && k !== "tenantId" && k !== "createdAt" && k !== "updatedAt") {
      if (!dynamicData) dynamicData = {};
      dynamicData[k] = data[k];
      hasDynamicKeys = true;
    }
  }

  if (id && !isUpdate && !(schemaCols && schemaCols["_id"])) {
    const idCol = schemaCols
      ? schemaCols["id"]
      : ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
    if (idCol && idCol.name !== "_id") {
      values[idCol.name] = id;
    }
  }

  if (
    !isUpdate &&
    options?.tenantId &&
    (schemaCols ? schemaCols["tenantId"] : ctx.getColumn(table, "tenantId"))
  ) {
    values.tenantId = options.tenantId;
  }

  if (
    !isUpdate &&
    (schemaCols ? schemaCols["createdAt"] : ctx.getColumn(table, "createdAt")) &&
    values.createdAt === undefined
  ) {
    values.createdAt = now;
  }
  if (schemaCols ? schemaCols["updatedAt"] : ctx.getColumn(table, "updatedAt")) {
    values.updatedAt = now;
  }

  if (
    (schemaCols ? schemaCols["collection"] : ctx.getColumn(table, "collection")) &&
    "collection" in data
  ) {
    values.collection = data.collection;
  }

  if (schemaCols ? schemaCols["publishedAt"] : ctx.getColumn(table, "publishedAt")) {
    const pubAt = data.publishedAt || data.metadata?.publishedAt;
    if (pubAt !== undefined) {
      values.publishedAt = pubAt;
    }
  }

  if ((schemaCols ? schemaCols["slug"] : ctx.getColumn(table, "slug")) && "slug" in data) {
    values.slug = data.slug;
  }
  if ((schemaCols ? schemaCols["locale"] : ctx.getColumn(table, "locale")) && "locale" in data) {
    values.locale = data.locale;
  }

  if (hasDataCol && (!isUpdate || hasDynamicKeys || "data" in data)) {
    const resolvedDynamic = dynamicData ?? {};
    const suppliedPhysicalData = values.data !== undefined;
    if (!suppliedPhysicalData) {
      values.data = ctx.shouldJsonSerializeInPrepare
        ? JSON.stringify(resolvedDynamic) || "{}"
        : resolvedDynamic;
    }
    if (
      !suppliedPhysicalData &&
      isUpdate &&
      hasDynamicKeys &&
      (options as { replaceData?: boolean })?.replaceData !== true
    ) {
      setJsonDataPatch(values, resolvedDynamic);
    }
  }

  if (!ctx.persistTimestampsAsDate) {
    return values;
  }

  const result = convertISOToDates(values, {
    ...ctx.convertDatesOptions,
    table: getTableName(table),
  });

  return result;
}

// ─── JSON partial-update merge ───
// ---------------------------------------------------------------------------
// JSON partial-update merge primitives (shared by every SQL dialect)
// ---------------------------------------------------------------------------

/**
 * - `"operator"` — the dialect's merge operator is an exact shallow merge
 *   (PostgreSQL `jsonb || jsonb`); any patch merges in SQL.
 * - `"subset"` — the operator is RFC 7396 (recursive, null-deleting); only
 *   scalar/array patches may stay in SQL, everything else hydrates in JS.
 */
export type JsonPatchMergeMode = "operator" | "subset";

/** PostgreSQL's default wrapper: `COALESCE("data", '{}'::jsonb) || $1::jsonb`. */
const DEFAULT_JSON_MERGE_WRAPPER: { prefix: string; suffix: string } = {
  prefix: `COALESCE("data", '{}'::jsonb) || `,
  suffix: `::jsonb`,
};

export function jsonMergeWrapperExpression(colSql: string): { prefix: string; suffix: string } {
  if (colSql === `"data"`) return DEFAULT_JSON_MERGE_WRAPPER;
  return { prefix: `COALESCE(${colSql}, '{}'::jsonb) || `, suffix: `::jsonb` };
}

/**
 * Can the live JSON patch be merged inside ONE statement on this dialect?
 * "operator" dialects always can; "subset" dialects only for the patches
 * `json_patch`/`JSON_MERGE_PATCH` express identically to a shallow merge.
 */
export function canMergeJsonPatchInOneStatement(
  mode: JsonPatchMergeMode,
  patch: Record<string, unknown>,
): boolean {
  return mode === "operator" || !jsonPatchNeedsJsMerge(patch);
}

/**
 * Shallow merge used when the dialect operator would recurse or delete keys:
 * every patch key replaces the stored value, explicit `null` is kept.
 */
export function mergeJsonPatchShallow(
  stored: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...stored };
  for (const key in patch) {
    if (Object.hasOwn(patch, key)) merged[key] = patch[key];
  }
  return merged;
}

/**
 * Drizzle SET value for the JSON `data` column: a bound patch parameter wrapped
 * in the dialect merge operator. The patch is passed as a parameter, never
 * interpolated into the SQL text.
 */
function jsonMergeSqlValue(
  wrapper: { prefix: string; suffix: string },
  patch: Record<string, unknown>,
): SQL {
  return sql`${sql.raw(wrapper.prefix)}${JSON.stringify(patch)}${sql.raw(wrapper.suffix)}`;
}

/**
 * Structural contract required by the JSON patch pipeline from the SQL adapter.
 */
export interface SqlJsonPatchContext {
  readonly shouldJsonSerializeInPrepare: boolean;
  readonly jsonPatchMergeMode: JsonPatchMergeMode;
  readJsonDataColumn(
    table: any,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<Record<string, unknown> | null>;
  jsonMergeWrapper(colSql: string): { prefix: string; suffix: string };
  getColumn(table: any, name: string): any;
  quoteIdentifier(name: string): string;
  jsonKeyPatchExpression(colSql: string, entries: ReadonlyArray<readonly [string, string]>): SQL;
}

/**
 * Validates that a patch key addresses exactly one top-level identifier.
 */
export function assertTopLevelJsonPatchKey(key: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(
      `Unsupported JSON patch key "${key}": key-level patching addresses top-level keys only ` +
        `(a nested path is created by SQLite, ignored by MariaDB, a no-op on PostgreSQL)`,
    );
  }
  return key;
}

/**
 * Serializes a patch value ensuring no undefined values are written.
 */
export function serializeJsonPatchValue(key: string, value: unknown): string {
  if (value === undefined) {
    throw new Error(
      `JSON patch value for "${key}" is undefined (no JSON representation) — omit the key`,
    );
  }
  const text = JSON.stringify(value);
  if (typeof text !== "string") {
    throw new Error(`JSON patch value for "${key}" is not JSON-serializable`);
  }
  return text;
}

/**
 * Merge a partial-update JSON patch into `values.data` in JS, reading the
 * stored blob first.
 */
export async function hydrateSqlJsonDataPatch(
  ctx: SqlJsonPatchContext,
  values: Record<string, unknown>,
  table: any,
  id: DatabaseId,
  options: BaseQueryOptions,
): Promise<void> {
  const patch = getJsonDataPatch(values);
  if (!patch) return;
  const stored = await ctx.readJsonDataColumn(table, id, options);
  if (stored === null) {
    throw new Error(
      `Cannot merge partial update: no row "${String(id)}" to merge into (fail-closed, nothing written)`,
    );
  }
  const merged = mergeJsonPatchShallow(stored, patch);
  values.data = ctx.shouldJsonSerializeInPrepare ? JSON.stringify(merged) || "{}" : merged;
  clearJsonDataPatch(values);
}

/**
 * Build SQL value for merging a JSON patch in one statement.
 */
export function buildJsonMergeSetValue(
  ctx: SqlJsonPatchContext,
  table: any,
  patch: Record<string, unknown>,
): SQL {
  const physName = ctx.getColumn(table, "data")?.name ?? "data";
  const wrapper = ctx.jsonMergeWrapper(
    ctx.quoteIdentifier(assertSafeSqlIdentifier(physName, "column")),
  );
  return jsonMergeSqlValue(wrapper, patch);
}

/**
 * Inject the dialect merge operator into Drizzle `.set()` values.
 */
export function applySqlJsonMergeToSet(
  ctx: SqlJsonPatchContext,
  values: Record<string, unknown>,
  table: any,
  patch: Record<string, unknown>,
): void {
  values.data = buildJsonMergeSetValue(ctx, table, patch);
  clearJsonDataPatch(values);
}

/**
 * Merge-aware Drizzle `.set()` values: injects the dialect merge operator for
 * the `data` blob when the patch is expressible in one statement, and hydrates
 * + merges in JS when it is not.
 */
export async function mergeSqlJsonPatchIntoSet(
  ctx: SqlJsonPatchContext,
  values: Record<string, unknown>,
  table: any,
  id: DatabaseId,
  options: BaseQueryOptions,
): Promise<void> {
  const patch = getJsonDataPatch(values);
  if (!patch) return;
  if (canMergeJsonPatchInOneStatement(ctx.jsonPatchMergeMode, patch)) {
    applySqlJsonMergeToSet(ctx, values, table, patch);
    return;
  }
  await hydrateSqlJsonDataPatch(ctx, values, table, id, options);
}

/**
 * Drizzle `.set()` value that patches individual top-level keys of one JSON
 * column *inside* the UPDATE.
 */
export function buildJsonKeyPatchSetValue(
  ctx: SqlJsonPatchContext,
  table: any,
  column: string,
  patch: Record<string, unknown>,
): SQL {
  const physName = ctx.getColumn(table, column)?.name ?? column;
  const colSql = ctx.quoteIdentifier(assertSafeSqlIdentifier(physName, "column"));
  const entries = Object.entries(patch).map(
    ([key, value]) =>
      [assertTopLevelJsonPatchKey(key), serializeJsonPatchValue(key, value)] as const,
  );
  return ctx.jsonKeyPatchExpression(colSql, entries);
}

// ─── Upsert pipelines ───
/**
 * Structural view of the Drizzle insert builder's conflict-resolution surface.
 * `getDrizzleInstance` is opaque on the adapter contract, so the handle is
 * described once here instead of casting at every call site.
 */
export type DrizzleUpsertStatement = {
  run?: () => Promise<unknown>;
  returning: () => Promise<unknown[]>;
  onDuplicateKeyUpdate(config: { set: Record<string, unknown> }): DrizzleUpsertStatement;
  onConflictDoUpdate(config: {
    target: unknown;
    set: Record<string, unknown>;
    setWhere?: unknown;
  }): DrizzleUpsertStatement;
};

/** Write-side handle returned by `getDrizzleInstance`. */
export type DrizzleWriteHandle = {
  insert(table: unknown): {
    values(rows: unknown): DrizzleUpsertStatement;
  };
};

/**
 * Structural contract required by the SQL upsert pipeline from its host adapter.
 */
export interface SqlUpsertContext {
  readonly type: string;
  readonly insertReturnsRows: boolean;
  readonly persistTimestampsAsDate: boolean;
  readonly convertDatesOptions: Record<string, unknown>;
  getTable(collection: string): Table;
  getColumn(table: unknown, name: string): Column | undefined;
  ensureTableSchemaRegistered(table: unknown, collection: string): void;
  isMissingTableError(err: unknown): boolean;
  getDrizzleInstance(options?: BaseQueryOptions): DrizzleWriteHandle;
  prepareValues(
    table: unknown,
    data: unknown,
    id: unknown,
    now: Date | string,
    options: unknown,
    isUpdateOverride?: boolean,
  ): Record<string, unknown>;
  writeNow(): Date | string;
  withWriteLock<T>(fn: () => T | Promise<T>): Promise<T>;
  validateEntryId(
    collection: string,
    id: DatabaseId | undefined | null,
  ): DatabaseResult<unknown> | null;
  wrap<T>(
    operation: () => Promise<T>,
    errorCode: string,
    metricName?: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  findOne<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T | null>>;
  update<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    data: EntityUpdate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  insert<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  canMergeJsonInOneStatement(patch: Record<string, unknown>): boolean;
  quoteIdentifier(name: string): string;
  jsonMergeWrapper(colSql: string): { prefix: string; suffix: string };
  jsonUpsertMergeSet(table: unknown): SQL;
}

/**
 * Conflict-branch SET expression for the JSON `data` column: the dialect merge of the
 * STORED blob with the row the INSERT proposed (`excluded."data"` on PostgreSQL/SQLite,
 * `VALUES(data)` on MariaDB).
 */
export function buildJsonUpsertMergeSet(ctx: SqlUpsertContext, table: unknown): SQL {
  const plainName = assertSafeSqlIdentifier(ctx.getColumn(table, "data")?.name ?? "data", "column");
  const tableName = assertSafeSqlIdentifier(getTableName(table as Table), "table");
  const storedRef = `${ctx.quoteIdentifier(tableName)}.${ctx.quoteIdentifier(plainName)}`;
  const { prefix, suffix } = ctx.jsonMergeWrapper(storedRef);
  const mysql = ctx.type === "mariadb";
  const incoming = mysql
    ? sql`VALUES(${sql.identifier(plainName)})`
    : sql`excluded.${sql.identifier(plainName)}`;
  return sql`${sql.raw(prefix)}${incoming}${sql.raw(suffix)}`;
}

/** findOne then insert/update — used when the conflict target is not `_id`. */
async function upsertByFind<T extends BaseEntity>(
  ctx: SqlUpsertContext,
  collection: string,
  query: QueryFilter<T>,
  data: EntityCreate<T>,
  options: BaseQueryOptions,
): Promise<DatabaseResult<T>> {
  // 🔒 FIND-THEN-INSERT/UPDATE is a read-modify-write race without a lock: two
  // callers can both miss `findOne` and both INSERT → duplicate rows / unique
  // violation. Serialize under the adapter's write lock (reentrant; a no-op
  // where the engine has no cross-process writers).
  return ctx.withWriteLock(async () => {
    const existing = await ctx.findOne(collection, query, options);
    if (existing.success && existing.data) {
      const existingId =
        (existing.data as { _id?: DatabaseId; id?: DatabaseId })._id ||
        (existing.data as { id?: DatabaseId }).id;
      if (existingId) {
        return ctx.update(collection, existingId, data as EntityUpdate<T>, options);
      }
    }
    return ctx.insert(collection, data, options);
  });
}

/**
 * One INSERT … ON CONFLICT (_id) / ON DUPLICATE KEY per chunk.
 * SQLite/PostgreSQL use `excluded.*`; MariaDB uses `VALUES()`.
 */
async function executeUpsertById<T extends BaseEntity>(
  ctx: SqlUpsertContext,
  collection: string,
  rows: Array<{ id: string; data: EntityCreate<T> }>,
  options: BaseQueryOptions,
  opts: { returning: boolean },
): Promise<T[]> {
  const table = ctx.getTable(collection);
  if (!table) throw new Error(`Collection table not found: ${collection}`);
  ctx.ensureTableSchemaRegistered(table, collection);

  const idCol = ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
  if (!idCol) throw new Error("ID column not found");

  const now = ctx.writeNow();
  const len = rows.length;
  const batchValues: Record<string, unknown>[] = Array.from({ length: len });
  for (let i = 0; i < len; i++) {
    batchValues[i] = ctx.prepareValues(table, rows[i].data, rows[i].id, now, options);
  }
  if (!ctx.persistTimestampsAsDate) {
    for (let i = 0; i < len; i++) {
      batchValues[i] = convertIsoDatesForDrizzleWrite(batchValues[i], collection);
    }
  }

  const mysql = ctx.type === "mariadb";
  const skipReturning =
    !opts.returning || (options as { skipReturning?: boolean }).skipReturning === true;
  const wantReturning = !skipReturning && ctx.insertReturnsRows && !mysql;

  const cols = new Set<string>();
  for (let i = 0; i < len; i++) {
    for (const k in batchValues[i]) cols.add(k);
  }

  // 🛡️ TENANT ISOLATION: `tenantId` is never written by the conflict branch —
  // ownership is immutable, so a cross-tenant PK collision can no longer
  // reassign the row to the caller's tenant. The remaining assignments are
  // additionally guarded (setWhere on PG/SQLite, IF() on MariaDB) so a
  // conflict against another tenant's row leaves it untouched.
  const tenantCol = ctx.getColumn(table, "tenantId");
  const tenantColName = tenantCol?.name;
  const setObj: Record<string, unknown> = {};
  for (const k of cols) {
    if (k === "_id" || k === "id" || k === "createdAt" || k === "tenantId") continue;
    const phys = assertSafeSqlIdentifier(ctx.getColumn(table, k)?.name ?? k, "column");
    setObj[k] = mysql
      ? tenantColName
        ? sql`IF(${sql.identifier(tenantColName)} <=> VALUES(${sql.identifier(tenantColName)}), VALUES(${sql.identifier(phys)}), ${sql.identifier(phys)})`
        : sql`VALUES(${sql.identifier(phys)})`
      : sql`excluded.${sql.identifier(phys)}`;
  }

  // 🔀 PARTIAL-UPSERT MERGE: the conflict branch MERGES the JSON `data` blob instead of
  // assigning the proposed one, so a payload that omits a field keeps the stored value
  // (MongoDB `$set` semantics). A patch the dialect operator cannot express exactly
  // (nested object / explicit null on SQLite + MariaDB, whose operators are RFC 7396)
  // takes the per-row find→update path instead, which hydrates and merges in JS.
  if (cols.has("data")) {
    const mergeable = batchValues.every((v) => {
      const patch = getJsonDataPatch(v);
      return patch ? ctx.canMergeJsonInOneStatement(patch) : true;
    });
    if (!mergeable) {
      const out: T[] = [];
      for (const row of rows) {
        const res = await upsertByFind(
          ctx,
          collection,
          { _id: row.id } as unknown as QueryFilter<T>,
          row.data,
          options,
        );
        if (res.success && res.data) out.push(res.data as T);
      }
      return out;
    }
    const dataMerge = ctx.jsonUpsertMergeSet(table);
    const dataColName = assertSafeSqlIdentifier(
      ctx.getColumn(table, "data")?.name ?? "data",
      "column",
    );
    // MariaDB `ON DUPLICATE KEY UPDATE` has no WHERE clause, so the blob
    // merge gets the same tenant guard as the scalar columns above — otherwise a
    // cross-tenant PK collision still rewrote the victim's JSON payload.
    // PG/SQLite are covered by `setWhere` on the whole DO UPDATE.
    setObj.data =
      mysql && tenantColName
        ? sql`IF(${sql.identifier(tenantColName)} <=> VALUES(${sql.identifier(tenantColName)}), ${dataMerge}, ${sql.identifier(dataColName)})`
        : dataMerge;
  }
  if (Object.keys(setObj).length === 0) {
    const idName = idCol.name || "_id";
    setObj[idName] = sql`${idCol}`;
  }

  const maxParams = mysql || ctx.type === "postgresql" ? 65_000 : 900;
  const chunkSize = Math.max(1, Math.floor(maxParams / Math.max(cols.size, 1)));

  const run = async (): Promise<T[]> => {
    const db = ctx.getDrizzleInstance(options);
    const out: T[] = [];
    for (let start = 0; start < len; start += chunkSize) {
      const chunk = batchValues.slice(start, start + chunkSize);
      const insert = db.insert(table).values(chunk);
      // Scope the conflict UPDATE to the caller's tenant so a PK collision with
      // another tenant's row is a no-op instead of a cross-tenant overwrite.
      const setWhere = tenantCol ? getTenantCondition(tenantCol, options) : undefined;
      const upserted = mysql
        ? insert.onDuplicateKeyUpdate({ set: setObj })
        : setWhere
          ? insert.onConflictDoUpdate({ target: idCol, set: setObj, setWhere })
          : insert.onConflictDoUpdate({ target: idCol, set: setObj });
      if (wantReturning) {
        const results = await (upserted as { returning: () => Promise<unknown[]> }).returning();
        out.push(
          ...(convertArrayDatesToISO(results as Record<string, unknown>[], {
            ...ctx.convertDatesOptions,
            table: collection,
          }) as T[]),
        );
      } else {
        await executeWrite(upserted);
        out.push(
          ...(convertArrayDatesToISO(chunk as Record<string, unknown>[], {
            ...ctx.convertDatesOptions,
            table: collection,
          }) as T[]),
        );
      }
    }
    return out;
  };

  try {
    return await run();
  } catch (err: unknown) {
    const provision = ctx as unknown as {
      createModel?: (schema: { _id: string; name: string; fields: [] }) => Promise<unknown>;
    };
    if (ctx.isMissingTableError(err) && typeof provision.createModel === "function") {
      await provision.createModel({ _id: collection, name: collection, fields: [] });
      return await run();
    }
    throw err;
  }
}

/**
 * Execute a single-record upsert. If the query specifies an `_id` conflict,
 * executes atomic ON CONFLICT / ON DUPLICATE KEY; otherwise falls back to find-then-insert.
 */
export async function executeSqlUpsert<T extends BaseEntity>(
  ctx: SqlUpsertContext,
  collection: string,
  query: QueryFilter<T>,
  data: EntityCreate<T>,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<T>> {
  const conflictId = extractPkConflictId(query);
  const invalid = ctx.validateEntryId(collection, conflictId as DatabaseId | null);
  if (invalid) return invalid as DatabaseResult<T>;
  if (!conflictId) {
    return upsertByFind(ctx, collection, query, data, options);
  }
  return ctx.wrap(
    async () => {
      const rows = await executeUpsertById(ctx, collection, [{ id: conflictId, data }], options, {
        returning: true,
      });
      return rows[0];
    },
    "UPSERT_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}

/**
 * Execute a multi-record upsert batch. Partitions items into PK-addressed items
 * (batched into executeUpsertById) and non-PK items (delegated to upsertByFind).
 */
export async function executeSqlUpsertMany<T extends BaseEntity>(
  ctx: SqlUpsertContext,
  collection: string,
  items: Array<{ query: QueryFilter<T>; data: EntityCreate<T> }>,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<T[]>> {
  if (!items.length) return { success: true, data: [] };
  for (const item of items) {
    const invalid = ctx.validateEntryId(
      collection,
      extractPkConflictId(item.query) as DatabaseId | null,
    );
    if (invalid) return invalid as DatabaseResult<T[]>;
  }
  return ctx.wrap(
    async () => {
      const byId: Array<{ id: string; data: EntityCreate<T> }> = [];
      const rest: Array<{ query: QueryFilter<T>; data: EntityCreate<T> }> = [];
      for (const item of items) {
        const id = extractPkConflictId(item.query);
        if (id) byId.push({ id, data: item.data });
        else rest.push(item);
      }
      const out: T[] = [];
      if (byId.length > 0) {
        const rows = await executeUpsertById(ctx, collection, byId, options, {
          returning: (options as { skipReturning?: boolean }).skipReturning !== true,
        });
        out.push(...rows);
      }
      for (const item of rest) {
        const res = await upsertByFind(ctx, collection, item.query, item.data, options);
        if (res.success && res.data) out.push(res.data as T);
      }
      return out;
    },
    "UPSERT_MANY_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}

// ─── Atomic increment ───
export interface SqlAtomicIncrementPlan {
  tableName: string;
  idColName: string;
  safeField: string;
  idStr: string;
  amountNum: number;
  hasDataCol: boolean;
  fieldIsColumn: boolean;
  tenantSql: string;
  tenantParams: readonly unknown[];
}

export interface SqlAtomicIncrementContext {
  dialect: "postgres" | "sqlite" | "mysql";
  tenantParamIndex?: (fieldIsColumn: boolean, hasDataCol: boolean) => number;
  mariaDoubleParseJson?: boolean;
  getTable(collection: string): unknown;
  getIdColumn(table: unknown): { name: string } | null | undefined;
  getColumn(table: unknown, name: string): unknown;
  wrap<T>(
    fn: () => Promise<T>,
    errorCode: string,
    context?: string,
    options?: BaseQueryOptions & { isWrite?: boolean },
  ): Promise<DatabaseResult<T>>;
  /** Run minimal-ack UPDATE without RETURNING; return affected row count. */
  execSkipReturning(plan: SqlAtomicIncrementPlan): Promise<number>;
  /**
   * Primary write+return path (e.g. `UPDATE ... RETURNING *`, or MariaDB
   * single-round-trip upsert when unscoped). Return `null` to fall back to
   * `execUpdateAndSelect`.
   */
  execReturning(plan: SqlAtomicIncrementPlan): Promise<Record<string, unknown> | null>;
  /** Fallback `UPDATE` + `SELECT * LIMIT 1` path. */
  execUpdateAndSelect?(plan: SqlAtomicIncrementPlan): Promise<Record<string, unknown> | null>;
}

/**
 * Executes a validated, tenant-scoped `atomicIncrement` across any SQL dialect.
 */
export async function executeSqlAtomicIncrement(
  ctx: SqlAtomicIncrementContext,
  collection: string,
  id: DatabaseId,
  field: string,
  amount: number,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<Record<string, unknown>>> {
  return ctx.wrap(
    async () => {
      const table = ctx.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const tableName = assertSafeSqlIdentifier(getTableName(table as Table), "table");
      const idCol = ctx.getIdColumn(table);
      if (!idCol) throw new Error("ID column not found");

      // Identifiers may be embedded; values (_id, amount, tenantId) are always bound.
      const idColName = assertSafeSqlIdentifier(idCol.name || "_id", "column");
      const safeField = assertSafeSqlIdentifier(field);
      const amountNum = assertFiniteAmount(amount);
      const idStr = String(id);
      const hasDataCol = Boolean(ctx.getColumn(table, "data"));
      // Materialized numeric fields live in a column — increment the column directly
      // (JSON patch on `data` would no-op for new rows whose field never entered the blob).
      const fieldIsColumn = Boolean(ctx.getColumn(table, field));

      const paramIndex = ctx.tenantParamIndex?.(fieldIsColumn, hasDataCol);
      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(
        options,
        ctx.dialect,
        paramIndex !== undefined ? { paramIndex } : undefined,
      );

      const plan: SqlAtomicIncrementPlan = {
        tableName,
        idColName,
        safeField,
        idStr,
        amountNum,
        hasDataCol,
        fieldIsColumn,
        tenantSql,
        tenantParams,
      };

      if (options.skipReturning === true) {
        const affected = await ctx.execSkipReturning(plan);
        if (affected === 0) {
          throw new Error(`Entry not found after increment: ${idStr}`);
        }
        return { _id: idStr };
      }

      const normalize = (row: Record<string, unknown>) =>
        convertDatesToISO(row, {
          table: collection,
          ...(ctx.mariaDoubleParseJson ? { mariaDoubleParseJson: true } : {}),
        }) as Record<string, unknown>;

      const returned = await ctx.execReturning(plan);
      if (returned) return normalize(returned);

      if (ctx.execUpdateAndSelect) {
        const fallbackRow = await ctx.execUpdateAndSelect(plan);
        if (fallbackRow) return normalize(fallbackRow);
      }

      throw new Error(`Entry not found after increment: ${idStr}`);
    },
    "ATOMIC_INCREMENT_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}
