/**
 * @file src/databases/core/relational-utils.ts
 * @description Standard utility functions for relational adapters. Zero-allocation where possible.
 *
 * ### 2027 Features:
 * - Schema-aware row conversion (per-table date/JSON column pre-computation)
 * - Zero-allocation iteration (for-in + hasOwnProperty everywhere)
 * - Ring-buffer conditions array pooling for filtered queries
 * - Centralized tenant filter logic (shouldBypass, getEffectiveTenantId, getTenantCondition, applyTenantFilter)
 */

import { generateUUID } from "@utils/native-utils";
import { isoDateStringToDate, nowISODateString } from "@src/utils/date";
import type {
  BaseQueryOptions,
  DatabaseError,
  DatabaseId,
  PaginatedResult,
  PaginationOptions,
} from "../db-interface";
import { hasTenantBypass } from "../system-tenant-scope";
import { eq, isNull } from "drizzle-orm";
import { assertTenantContext } from "@src/utils/security/safe-query";
import { normalizeCollectionTableName, collectionTableName } from "./collection-name";

export { isoDateStringToDate, nowISODateString };

/** Compact RFC 9562 UUIDv7 (32-hex, time-ordered) for relational `_id` columns. */
export const generateId = () => generateUUID().replace(/-/g, "") as DatabaseId;

export { validateId } from "./query-primitives";

export const createDatabaseError = (
  code: string,
  message: string,
  originalError?: unknown,
  statusCode?: number,
): DatabaseError => {
  const errObj =
    originalError && typeof originalError === "object"
      ? (originalError as Record<string, unknown>)
      : null;
  const nestedErr =
    errObj?.originalError && typeof errObj.originalError === "object"
      ? (errObj.originalError as Record<string, unknown>)
      : null;
  const originalCode =
    (typeof errObj?.code === "string" ? errObj.code : undefined) ||
    (typeof nestedErr?.code === "string" ? nestedErr.code : undefined);

  return {
    code,
    message,
    statusCode,
    originalCode,
    details: originalError,
  };
};

/**
 * Coerce a storage-shaped JSON array column into a real array.
 *
 * The adapter's registered-schema branch only JSON-parses columns listed in
 * `JSON_FIELDS`; anything it does not know is copied verbatim, so an array
 * column on SQLite/MariaDB arrives as TEXT (`'["a","b"]'`). A `length` check on
 * that string silently counts characters (a 2-code backup list spreads into
 * 50-odd single-character "codes"), and `.map()` on it throws.
 *
 * Guarded on purpose: null / empty / invalid input yields `[]` and never
 * throws, so a legacy or hand-edited row cannot crash a request.
 *
 * @param value Column value from any engine (array, JSON text, junk, null).
 * @returns The decoded array, or `[]` when the value is not an array.
 */
export function parseJsonArrayField<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  let current = value;
  // Legacy rows may carry a stringified string (older write paths) — unwrap a
  // bounded number of layers rather than recursing without a limit.
  for (let layer = 0; layer < 3 && typeof current === "string"; layer++) {
    const trimmed = current.trim();
    if (!trimmed) return [];
    try {
      current = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (Array.isArray(current)) return current as T[];
  }
  return Array.isArray(current) ? (current as T[]) : [];
}

export const normalizePath = (p: string) => p.replace(/^\/+|\/+$/g, "").replace(/\/+/g, "/");

const JSON_FIELDS = new Set([
  "data",
  "metadata",
  "config",
  "settings",
  "payload",
  "translations",
  "collectionDef",
  "thumbnails",
  "quota",
  "usage",
  "roleIds",
  "permissions",
  "preferences",
  "details",
  "errorDetails",
  "instances",
  // System-table array columns. The registered-schema branch only JSON-parses
  // `JSON_FIELDS ∩ columns`; an unlisted array column is copied verbatim, so on
  // SQLite/MariaDB it reached callers as TEXT. That made `history.push()` throw
  // and turned a 2-entry 2FA backup list into one "code" per character.
  "history", // workflow_instances.history
  "authenticators", // auth_users.authenticators (passkeys)
  "backupCodes", // auth_users.backupCodes (2FA recovery codes)
]);
const DATE_FIELDS = new Set([
  "createdAt",
  "updatedAt",
  "publishedAt",
  "expires",
  "expiresAt",
  "lastLoginAt",
  "timestamp",
  "appliedAt",
  "nextRunAt",
  "lastErrorAt",
  // NOTE: `lastError` is deliberately NOT a date field. It holds the failure
  // message in `svelty_jobs`/`svelty_outbox` (TEXT in all three schemas). Listing
  // it here made the schema-aware write conversion turn a message into an invalid
  // Date — every job retry/back-off write then bound an object on SQLite
  // ("Binding expected string, TypedArray, boolean, number, bigint or null") and
  // broke on PostgreSQL for the same reason.
  "deletedAt",
  "publishDate",
  "lastHit",
  "fetchedAt",
  "last2FAVerification",
  // Auth timestamps that were previously only normalised by the no-schema walk
  // (any Date instance → ISODateString). Registered tables use the targeted
  // dateCols loop instead, so they must be listed here or a PostgreSQL / SQLite
  // Date would leak through unconverted while MariaDB returns a string — the
  // same field in three shapes across four adapters.
  "lockoutUntil",
  "mfaVerifiedAt",
]);

// ============================================================================
// 2027: SCHEMA-AWARE COLUMN PRE-COMPUTATION
// ============================================================================
// Instead of checking every row key against DATE_FIELDS/JSON_FIELDS Sets on
// every row read/write, we compute the intersection once per table schema.
// Eliminates per-row Set.has() calls for keys that are neither dates nor JSON,
// and enables targeted iteration (only the known columns, not all keys).

const _tableDateCols = new Map<string, string[]>();
const _tableJsonCols = new Map<string, string[]>();
const _tableSkipKeys = new Map<string, Set<string>>();
const _tableBoolCols = new Map<string, Set<string>>();
/** Physical columns per table — the flatten merge must NOT let the `data`
 * blob override column values (columns are authoritative; data fills gaps). */
const _tableMergeSkipKeys = new Map<string, Set<string>>();

/**
 * SINGLE SOURCE OF TRUTH for a table's schema knowledge. The five legacy maps
 * above are DERIVED views of this record (kept for O(1) hot-path reads) — they
 * are written ONLY from here, so the parallel-registry drift class (late
 * boolean registration never updating the map, etc.) is structurally impossible.
 */
export interface TableMeta {
  table: string;
  /** All physical columns (base + materialized). */
  columns: string[];
  /** Date/timestamp columns (DATE_FIELDS ∩ columns). */
  dateCols: string[];
  /** JSON blob columns (JSON_FIELDS ∩ columns). */
  jsonCols: string[];
  /** date+json keys — skipped during the copy-remaining-keys pass. */
  skipKeys: Set<string>;
  /** Physical columns — the `data` blob merge must not override them. */
  mergeSkipKeys: Set<string>;
  /** Boolean columns — 0/1 coerced to true/false on raw reads. */
  boolCols: Set<string>;
}

const _tableMeta = new Map<string, TableMeta>();

/** The TableMeta record for a table (logical or physical name). */
export function getTableMeta(table: string): TableMeta | undefined {
  return _tableMeta.get(table);
}

/**
 * Consistency guard for the registry: every derived view must match the
 * TableMeta record. Throws on drift — used by unit tests and diagnostics.
 */
export function assertTableRegistryConsistent(table: string): void {
  const meta = _tableMeta.get(table);
  if (!meta) return;
  const fail = (what: string) => {
    throw new Error(`TableMeta drift for "${table}": ${what}`);
  };
  const expectedDate = meta.columns.filter((c) => DATE_FIELDS.has(c)).sort();
  const expectedJson = meta.columns.filter((c) => JSON_FIELDS.has(c)).sort();
  if (JSON.stringify([...meta.dateCols].sort()) !== JSON.stringify(expectedDate)) {
    fail(`dateCols != DATE_FIELDS ∩ columns`);
  }
  if (JSON.stringify([...meta.jsonCols].sort()) !== JSON.stringify(expectedJson)) {
    fail(`jsonCols != JSON_FIELDS ∩ columns`);
  }
  for (const c of meta.dateCols) {
    if (!meta.columns.includes(c)) fail(`dateCol "${c}" not in columns`);
  }
  for (const c of meta.jsonCols) {
    if (!meta.columns.includes(c)) fail(`jsonCol "${c}" not in columns`);
  }
  for (const c of meta.boolCols) {
    if (!meta.columns.includes(c)) fail(`boolCol "${c}" not in columns`);
  }
  for (const c of meta.mergeSkipKeys) {
    if (!meta.columns.includes(c)) fail(`mergeSkip "${c}" not in columns`);
  }
}

/**
 * Column names that are authoritative for a table — the `data` blob merge
 * skips them (row-store hybrid: materialized/base fields live in columns;
 * data fills only non-column gaps).
 */
export function getTableMergeSkipKeys(table: string): Set<string> | undefined {
  return (
    _tableMergeSkipKeys.get(table) ||
    _tableMergeSkipKeys.get(collectionTableName(table)) ||
    (table.startsWith("collection_") ? _tableMergeSkipKeys.get(table.slice(11)) : undefined)
  );
}

/**
 * Tables whose JSON `data` column is a DOCUMENT SNAPSHOT, not row-store fields.
 *
 * For collection rows the blob is a storage detail whose keys belong at the row
 * root. For `content_revisions` it is the revision payload itself: flattening it
 * would let the snapshot's `_id` overwrite the revision row's own primary key —
 * `cleanup()` then deleted nothing and the history grew unbounded — and would
 * delete `data`, leaving the UI's `revision.data` undefined.
 */
const _nestedDataTables = new Set<string>();

/** Mark a table's JSON `data` column as nested (parsed but never flattened). */
export function registerNestedDataTable(table: string): void {
  if (!table) return;
  const addVariants = (key: string) => {
    _nestedDataTables.add(key);
    _nestedDataTables.add(normalizeCollectionTableName(key));
    _nestedDataTables.add(key.startsWith("collection_") ? key.slice(11) : collectionTableName(key));
  };
  addVariants(table);
  // System tables are camelCase properties in the Drizzle schema (`contentRevisions`)
  // but snake_case tables on disk (`content_revisions`). The lookup above is exact-key,
  // so register both spellings instead of making every caller remember which to pass.
  const snake = table.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (snake !== table) addVariants(snake);
  _dateMetaCache.clear();
}

function isNestedDataTable(table: string | undefined): boolean {
  if (!table) return false;
  return (
    _nestedDataTables.has(table) ||
    _nestedDataTables.has(normalizeCollectionTableName(table)) ||
    (table.startsWith("collection_") && _nestedDataTables.has(table.slice(11)))
  );
}

/**
 * Boolean columns per table — the raw read paths return 0/1 for INTEGER/TINYINT
 * columns; the API contract expects real booleans (parity with the Drizzle
 * mode:"boolean" path). Conversion coerces 0/1 → false/true for these.
 */
export function getTableBooleanColumns(table: string): Set<string> | undefined {
  return (
    _tableBoolCols.get(table) ||
    _tableBoolCols.get(collectionTableName(table)) ||
    (table.startsWith("collection_") ? _tableBoolCols.get(table.slice(11)) : undefined)
  );
}

/** Registers a table's known date/JSON columns for zero-overhead conversion under both physical and logical table names. Registrations are ADDITIVE — knowledge only grows (a later registration with materialized/boolean columns augments an earlier base-only one; a later partial registration never shrinks the maps). The five legacy maps are derived from the single TableMeta record. */
export function registerTableSchema(
  table: string,
  columns: string[],
  booleanCols?: string[],
): void {
  if (!table) return;
  const dateCols = columns.filter((c) => DATE_FIELDS.has(c));
  const jsonCols = columns.filter((c) => JSON_FIELDS.has(c));
  const skipSet = new Set([...dateCols, ...jsonCols]);
  const boolSet = new Set(booleanCols || []);

  const registerKey = (key: string) => {
    const prev = _tableMeta.get(key);
    const merged: TableMeta = prev
      ? {
          table: key,
          columns: [...new Set([...prev.columns, ...columns])],
          dateCols: [...new Set([...prev.dateCols, ...dateCols])],
          jsonCols: [...new Set([...prev.jsonCols, ...jsonCols])],
          skipKeys: new Set([...prev.skipKeys, ...skipSet]),
          mergeSkipKeys: new Set([...prev.mergeSkipKeys, ...columns]),
          boolCols: new Set([...prev.boolCols, ...boolSet]),
        }
      : {
          table: key,
          columns: [...columns],
          dateCols,
          jsonCols,
          skipKeys: skipSet,
          mergeSkipKeys: new Set(columns),
          boolCols: boolSet,
        };
    _tableMeta.set(key, merged);
    // Derived views — hot-path readers keep O(1) map lookups, zero change.
    _tableDateCols.set(key, merged.dateCols);
    _tableJsonCols.set(key, merged.jsonCols);
    _tableSkipKeys.set(key, merged.skipKeys);
    _tableMergeSkipKeys.set(key, merged.mergeSkipKeys);
    _tableBoolCols.set(key, merged.boolCols);
  };

  registerKey(table);
  // Canonical physical-name variant: normalizeCollectionTableName strips
  // hyphens so the variant key matches the physical table name getTable
  // produces for hyphenated ids (the old prefix-toggle kept the hyphens in
  // the variant key, which never matched the physical table).
  registerKey(normalizeCollectionTableName(table));
  if (table.startsWith("collection_")) {
    registerKey(table.slice(11));
  } else {
    registerKey(collectionTableName(table));
  }
  // C3: a late registration must invalidate every compiled converter built from
  // the previous column plan, not just the metadata cache.
  _schemaVersion++;
  _rowConverterCache.clear();
  _dateMetaCache.clear();
}

export function getTableDateColumns(table: string): string[] {
  return (
    _tableDateCols.get(table) ||
    _tableDateCols.get(collectionTableName(table)) ||
    (table.startsWith("collection_") ? _tableDateCols.get(table.slice(11)) : undefined) ||
    []
  );
}

export function getTableJsonColumns(table: string): string[] {
  return (
    _tableJsonCols.get(table) ||
    _tableJsonCols.get(collectionTableName(table)) ||
    (table.startsWith("collection_") ? _tableJsonCols.get(table.slice(11)) : undefined) ||
    []
  );
}

// ============================================================================
// 2027: CONDITIONS ARRAY POOL (for filtered queries)
// ============================================================================
// Every mapQuery call allocates `const conditions: SQL[] = []`. Instead, we
// provide a ring-buffer pool of reusable arrays. Callers acquire, build, pass
// to and(...), then implicitly release (array is cleared by next acquire).

const _condPoolSize = 128;
const _condPool: SQL[][] = Array.from({ length: _condPoolSize }, () => []);
let _condPoolIdx = 0;

/** Acquires a reusable conditions array from the ring-buffer pool. */
export function acquireConditionsArray(): SQL[] {
  const arr = _condPool[_condPoolIdx];
  _condPoolIdx = (_condPoolIdx + 1) % _condPoolSize;
  arr.length = 0; // clear without deallocation
  return arr;
}

import type { SQL } from "drizzle-orm";

// ============================================================================
// CORE TRANSFORMERS
// ============================================================================

function isDateLike(v: unknown): v is { getTime(): number } {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { getTime?: unknown }).getTime === "function"
  );
}

export const safeDate = (input: unknown): Date => {
  if (isDateLike(input)) {
    return new Date(input.getTime());
  }
  return new Date(input as string | number | Date);
};

function isJsonString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 1 &&
    (value[0] === "{" || value[0] === "[" || value[0] === '"')
  );
}

/** Parse string JSON columns; native jsonb objects (PostgreSQL) pass through unchanged. */
function normalizeJsonFieldValue(
  value: unknown,
  _options?: { mariaDoubleParseJson?: boolean },
): unknown {
  let v = value;
  // Parse through every JSON-string layer — legacy rows may be double-encoded
  // ("stringified string") from older write paths; a single pass leaves them
  // as strings and permission bitsets silently degrade to empty.
  const maxLayers = 3;
  for (let i = 0; i < maxLayers; i++) {
    if (!isJsonString(v)) break;
    try {
      const next = JSON.parse(v as string);
      if (next === v) break;
      v = next;
    } catch {
      break;
    }
  }
  return v;
}

function flattenDataColumn(
  result: Record<string, unknown>,
  key: string,
  value: unknown,
  skipMerge?: Set<string> | null,
): boolean {
  if (key === "data" && value && typeof value === "object" && !Array.isArray(value)) {
    // A collection field literally named `data` lands on the root through the merge below;
    // when the blob carries no such key, `result.data` can only be the storage blob itself.
    const blobCarriesDataField = Object.hasOwn(value as Record<string, unknown>, "data");
    if (!skipMerge || skipMerge.size === 0) {
      Object.assign(result, value);
    } else {
      // Row-store hybrid: columns are authoritative — data fills only gaps.
      const src = value as Record<string, unknown>;
      for (const k in src) {
        if (Object.hasOwn(src, k) && !skipMerge.has(k)) {
          result[k] = src[k];
        }
      }
    }
    // 🔎 The blob is a storage detail, not a document field: its keys are at the root
    // now, so keeping it serialized EVERY field twice — measured on the competitive
    // read lane as 2.14x the stored document (1558 B doc: ~200 B system columns + a
    // 1558 B blob + the same fields flattened again). Only the blob is dropped; a field
    // named `data` inside it was merged above and is left alone. Returns true so callers
    // do NOT copy the raw blob (or its TEXT form) back onto the row.
    //
    // The check is by key, not identity: `normalizeJsonFieldValue` PARSES a TEXT blob into
    // a new object, so `result.data !== value` for every SQLite/MariaDB row while the key
    // still held the raw string.
    if (!blobCarriesDataField) delete result.data;
    return true;
  }
  return false;
}

/** Coerce 0/1 column values to booleans for registered boolean columns (raw
 * paths return INTEGER/TINYINT — the API contract expects true/false). */
function coerceBooleanCols(
  row: Record<string, unknown>,
  table: string | undefined,
  cachedBools?: Set<string>,
): void {
  const bools = cachedBools ?? (table ? getTableBooleanColumns(table) : undefined);
  if (!bools || bools.size === 0) return;
  for (const k of bools) {
    const v = row[k];
    if (v === 0 || v === 1) row[k] = v === 1;
  }
}

/** Pre-resolved schema metadata for zero-overhead batch date conversion. */
export interface DateConversionMeta {
  table: string | undefined;
  hasSchema: boolean;
  dateCols: string[] | null;
  jsonCols: string[] | null;
  skipMerge: Set<string> | null;
  bools: Set<string> | undefined;
  /** Parse the JSON `data` column but keep it nested (snapshot tables). */
  nestedData: boolean;
}

const _dateMetaCache = new Map<string, DateConversionMeta>();

export function resolveDateConversionMeta(
  rawTable: string | undefined,
  skipJson?: boolean,
): DateConversionMeta {
  if (!rawTable) {
    return {
      table: undefined,
      hasSchema: false,
      dateCols: null,
      jsonCols: null,
      skipMerge: null,
      bools: undefined,
      nestedData: false,
    };
  }
  const cacheKey = skipJson ? `${rawTable}:1` : rawTable;
  const hit = _dateMetaCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const table = _tableDateCols.has(rawTable)
    ? rawTable
    : _tableDateCols.has(collectionTableName(rawTable))
      ? collectionTableName(rawTable)
      : rawTable.startsWith("collection_") && _tableDateCols.has(rawTable.slice(11))
        ? rawTable.slice(11)
        : rawTable;
  const hasSchema = _tableDateCols.has(table);
  const dateCols = hasSchema ? getTableDateColumns(table) : null;
  const jsonCols = hasSchema && !skipJson ? getTableJsonColumns(table) : null;
  const skipMerge = getTableMergeSkipKeys(table) ?? null;
  const bools = getTableBooleanColumns(table);
  const nestedData = isNestedDataTable(table);
  const meta: DateConversionMeta = {
    table,
    hasSchema,
    dateCols,
    jsonCols,
    skipMerge,
    bools,
    nestedData,
  };
  if (_dateMetaCache.size < 512) {
    _dateMetaCache.set(cacheKey, meta);
  }
  return meta;
}

// ============================================================================
// PRE-COMPILED PER-TABLE ROW CONVERTERS (C3)
// ============================================================================

/**
 * `resolveDateConversionMeta` caches the per-table plan, but the row loop still
 * re-derived it for every row: a call into `convertDatesToISO`, a seven-field
 * destructure, an `options.skipJson` re-test, a `Set` iteration for the boolean
 * columns and two timestamp regexes per already-ISO date string. A compiled
 * converter closes over the resolved plan once per (table, schema version,
 * skipJson) and assigns fields directly.
 *
 * Invalidation: `registerTableSchema` bumps `_schemaVersion` and clears this
 * cache, so a registration that arrives after a plan was built can never be
 * served the stale one. Tables without a registered schema get no plan at all
 * and keep the generic path (`convertDatesToISOGeneric`).
 */
type CompiledRowConverter = (row: Record<string, unknown>) => Record<string, unknown>;

interface CompiledRowPlan {
  inPlace: CompiledRowConverter;
  copy: CompiledRowConverter;
}

const _rowConverterCache = new Map<string, CompiledRowPlan>();
let _schemaVersion = 0;

/**
 * True when a string is already in the strict ISO form this module produces.
 * Both timestamp normalizers (`isPgTimestampString`, `isSqlTimestampString`)
 * require a space at index 10; ISO 8601 puts "T" there, so such a value can
 * never match either of them and skipping them is byte-identical.
 */
function isIsoWireString(v: string): boolean {
  return v.charCodeAt(10) === 84; // "T"
}

function compileInPlaceConverter(
  meta: DateConversionMeta,
  skipJson: boolean,
): CompiledRowConverter {
  const dates = meta.dateCols as string[];
  const json = skipJson ? null : meta.jsonCols;
  const bools = meta.bools && meta.bools.size > 0 ? [...meta.bools] : null;
  const skipMerge = meta.skipMerge;
  const nestedData = meta.nestedData;

  return (row: Record<string, unknown>) => {
    // 🚀 SINGLE-PASS IN-PLACE FAST PATH: mutates only columns that need
    // conversion without a redundant pre-scan pass across all date/JSON fields.
    for (let i = 0; i < dates.length; i++) {
      const k = dates[i];
      const v = row[k];
      if (v === null || v === undefined) continue;
      const t = typeof v;
      if (t === "number") {
        if (isEpochMs(v)) row[k] = new Date(v).toISOString();
      } else if (t === "string") {
        const s = v as string;
        if (isIsoWireString(s)) continue;
        if (isPgTimestampString(s)) row[k] = pgTimestampToIso(s);
        else if (isSqlTimestampString(s)) row[k] = sqlTimestampToIso(s);
      } else if (v instanceof Date) {
        row[k] = v.toISOString();
      } else if (t === "object" && typeof (v as { getTime?: unknown }).getTime === "function") {
        row[k] = new Date((v as { getTime(): number }).getTime()).toISOString();
      }
    }
    if (json !== null) {
      for (let i = 0; i < json.length; i++) {
        const k = json[i];
        const raw = row[k];
        if (raw === null || raw === undefined) continue;
        if (typeof raw === "string") {
          const v = normalizeJsonFieldValue(raw);
          if (nestedData || !flattenDataColumn(row, k, v, skipMerge)) row[k] = v;
        } else if (
          !nestedData &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          !(raw instanceof Date)
        ) {
          flattenDataColumn(row, k, raw, skipMerge);
        }
      }
    }
    if (bools !== null) {
      for (let i = 0; i < bools.length; i++) {
        const k = bools[i];
        const v = row[k];
        if (v === 0 || v === 1) row[k] = v === 1;
      }
    }
    return row;
  };
}

function compileCopyConverter(meta: DateConversionMeta, skipJson: boolean): CompiledRowConverter {
  const dates = meta.dateCols as string[];
  const json = skipJson ? null : meta.jsonCols;
  const bools = meta.bools && meta.bools.size > 0 ? [...meta.bools] : null;
  const skipMerge = meta.skipMerge;
  const nestedData = meta.nestedData;
  const skipKeys = _tableSkipKeys.get(meta.table!) || new Set([...dates, ...(meta.jsonCols || [])]);

  return (row: Record<string, unknown>) => {
    const result: Record<string, unknown> = {};

    for (let i = 0; i < dates.length; i++) {
      const k = dates[i];
      const v = row[k];
      if (v instanceof Date) {
        result[k] = v.toISOString();
      } else if (isDateLike(v)) {
        result[k] = new Date(v.getTime()).toISOString();
      } else if (isEpochMs(v)) {
        result[k] = new Date(v).toISOString();
      } else if (isPgTimestampString(v)) {
        result[k] = pgTimestampToIso(v);
      } else if (isSqlTimestampString(v)) {
        result[k] = sqlTimestampToIso(v);
      } else {
        result[k] = v;
      }
    }

    if (json !== null) {
      for (let i = 0; i < json.length; i++) {
        const k = json[i];
        const v = normalizeJsonFieldValue(row[k]);
        if (nestedData || !flattenDataColumn(result, k, v, skipMerge)) result[k] = v;
      }
    }

    // With schema: copy non-date, non-json keys (cached skipKeys Set — zero per-row allocation)
    for (const k in row) {
      if (!Object.hasOwn(row, k)) continue;
      if (skipKeys.has(k) || result[k] !== undefined) continue;
      result[k] = row[k];
    }

    if (bools !== null) {
      for (let i = 0; i < bools.length; i++) {
        const k = bools[i];
        const v = result[k];
        if (v === 0 || v === 1) result[k] = v === 1;
      }
    }
    return result;
  };
}

/** Plan lookup; `null` means "no registered schema" → generic fallback. */
function getCompiledRowPlan(meta: DateConversionMeta, skipJson: boolean): CompiledRowPlan | null {
  if (!meta.hasSchema || !meta.dateCols) return null;
  const key = `${_schemaVersion}:${meta.table ?? ""}:${skipJson ? 1 : 0}`;
  const hit = _rowConverterCache.get(key);
  if (hit !== undefined) return hit;
  if (_rowConverterCache.size >= 512) _rowConverterCache.clear();
  const plan: CompiledRowPlan = {
    inPlace: compileInPlaceConverter(meta, skipJson),
    copy: compileCopyConverter(meta, skipJson),
  };
  _rowConverterCache.set(key, plan);
  return plan;
}

/**
 * True when a value is an epoch-millisecond timestamp (> 1973-03-10, i.e. a
 * real timestamp, never a small int column value like a count or error code).
 * SQLite raw paths store timestamps as INTEGER ms — reads MUST normalize them
 * to ISODateString at the adapter boundary (single representation contract).
 */
function isEpochMs(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 100_000_000_000;
}

/**
 * postgres.js renders timestamptz as "2026-08-09 22:25:38.488+00" (space
 * separator, hour-only offset) — valid for the DB but NOT ISO 8601. Normalize
 * to ISODateString at the adapter boundary (single representation contract).
 */
const PG_TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/;

function isPgTimestampString(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 19 || v.length > 35) return false;
  if (v[4] !== "-" || v[7] !== "-" || v[10] !== " ") return false;
  return PG_TS_RE.test(v);
}

export function pgTimestampToIso(v: string): string {
  // Fast zero-Date/zero-regex path for UTC wire strings ("YYYY-MM-DD HH:mm:ss[.f...]+00[:00]")
  let suffixLen = 0;
  if (v.endsWith("+00") || v.endsWith("-00")) {
    suffixLen = 3;
  } else if (v.endsWith("+00:00") || v.endsWith("-00:00")) {
    suffixLen = 6;
  }
  if (suffixLen > 0 && v.length >= 19 + suffixLen && v[10] === " ") {
    const bodyLen = v.length - suffixLen;
    const dateTime = `${v.slice(0, 10)}T${v.slice(11, 19)}`;
    if (bodyLen === 19) return `${dateTime}.000Z`;
    if (v[19] === ".") {
      const fracLen = bodyLen - 20;
      if (fracLen === 3) return `${dateTime}.${v.slice(20, 23)}Z`;
      const frac = fracLen < 3 ? v.slice(20, bodyLen).padEnd(3, "0") : v.slice(20, 23);
      return `${dateTime}.${frac}Z`;
    }
  }
  // Fallback for non-UTC offsets: V8's Date parser requires minute-precision offsets (`+02:00`, not `+02`).
  const withMinuteOffset = v.replace(/[+-]\d{2}$/, (m) => `${m}:00`);
  return new Date(withMinuteOffset.replace(" ", "T")).toISOString();
}

/**
 * Normalizes a postgres.js wire text value to ISO 8601 at driver parse time,
 * allowing `convertDatesToISO` to hit its zero-work fast path on PostgreSQL.
 */
export function normalizePgTimestampText(v: unknown): unknown {
  return isPgTimestampString(v) ? pgTimestampToIso(v) : v;
}

/**
 * MariaDB / MySQL renders DATETIME / TIMESTAMP as "2026-08-09 22:25:38.488" or "2026-08-09 22:25:38"
 * (space separator, no timezone suffix). Normalize to strict ISODateString UTC ("...Z")
 * at the adapter boundary (single representation contract).
 */
const SQL_TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function isSqlTimestampString(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 19 || v.length > 32) return false;
  if (v[4] !== "-" || v[7] !== "-" || v[10] !== " ") return false;
  return SQL_TS_RE.test(v);
}

export function sqlTimestampToIso(v: string): string {
  const dateTime = `${v.slice(0, 10)}T${v.slice(11, 19)}`;
  if (v.length === 19) return `${dateTime}.000Z`;
  if (v[19] === ".") {
    const frac = v.slice(20);
    if (frac.length === 3) return `${dateTime}.${frac}Z`;
    const padded = frac.length < 3 ? frac.padEnd(3, "0") : frac.slice(0, 3);
    return `${dateTime}.${padded}Z`;
  }
  return `${dateTime}.000Z`;
}

/** Generic (uncompiled) row conversion — the fallback when no schema is registered. */
function convertDatesToISOGeneric(
  row: Record<string, unknown>,
  meta: DateConversionMeta,
  skipJson: boolean,
  inPlace: boolean,
  options?: {
    mariaDoubleParseJson?: boolean;
    table?: string;
    inPlace?: boolean;
    skipJson?: boolean;
  },
): Record<string, unknown> {
  const { table, hasSchema, dateCols, jsonCols, skipMerge, bools, nestedData } = meta;

  if (inPlace && hasSchema && dateCols) {
    // 🚀 SINGLE-PASS IN-PLACE FAST PATH: mutates only columns that need
    // conversion without a redundant pre-scan pass across all date/JSON fields.
    for (let i = 0; i < dateCols.length; i++) {
      const k = dateCols[i];
      const v = row[k];
      if (v === null || v === undefined) continue;
      if (typeof v === "number") {
        if (isEpochMs(v)) row[k] = new Date(v).toISOString();
      } else if (typeof v === "string") {
        if (isPgTimestampString(v)) row[k] = pgTimestampToIso(v);
        else if (isSqlTimestampString(v)) row[k] = sqlTimestampToIso(v);
      } else if (v instanceof Date) {
        row[k] = v.toISOString();
      } else if (typeof v === "object" && typeof (v as any).getTime === "function") {
        row[k] = new Date((v as any).getTime()).toISOString();
      }
    }
    if (!skipJson && jsonCols && jsonCols.length > 0) {
      for (let i = 0; i < jsonCols.length; i++) {
        const k = jsonCols[i];
        const raw = row[k];
        if (raw === null || raw === undefined) continue;
        if (typeof raw === "string") {
          const v = normalizeJsonFieldValue(raw, options);
          if (nestedData || !flattenDataColumn(row, k, v, skipMerge)) row[k] = v;
        } else if (
          !nestedData &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          !(raw instanceof Date)
        ) {
          flattenDataColumn(row, k, raw, skipMerge);
        }
      }
    }
    coerceBooleanCols(row, table, bools);
    return row;
  }

  const result: Record<string, unknown> = {};

  if (dateCols && dateCols.length > 0) {
    // 🚀 2027 FAST PATH: Only convert known date columns
    for (let i = 0; i < dateCols.length; i++) {
      const k = dateCols[i];
      const v = row[k];
      if (v instanceof Date) {
        result[k] = v.toISOString();
      } else if (isDateLike(v)) {
        result[k] = new Date(v.getTime()).toISOString();
      } else if (isEpochMs(v)) {
        result[k] = new Date(v).toISOString();
      } else if (isPgTimestampString(v)) {
        result[k] = pgTimestampToIso(v);
      } else if (isSqlTimestampString(v)) {
        result[k] = sqlTimestampToIso(v);
      } else {
        result[k] = v;
      }
    }
  }

  if (!skipJson && jsonCols && jsonCols.length > 0) {
    for (let i = 0; i < jsonCols.length; i++) {
      const k = jsonCols[i];
      const v = normalizeJsonFieldValue(row[k], options);
      if (nestedData || !flattenDataColumn(result, k, v, skipMerge)) result[k] = v;
    }
  }

  // Copy remaining keys (neither date nor JSON) — only if schema registered
  if (dateCols) {
    // With schema: copy non-date, non-json keys (cached skipKeys Set — zero per-row allocation)
    const skipKeys = _tableSkipKeys.get(table!) || new Set([...dateCols, ...(jsonCols || [])]);
    for (const k in row) {
      if (!Object.hasOwn(row, k)) continue;
      if (skipKeys.has(k) || result[k] !== undefined) continue;
      result[k] = row[k];
    }
  } else {
    // No schema: fallback to full iteration (backward compatible)
    for (const k in row) {
      if (!Object.hasOwn(row, k)) continue;
      if (result[k] !== undefined) continue;
      let v = row[k];
      if (v instanceof Date || isDateLike(v)) {
        v = (v instanceof Date ? v : new Date(v.getTime())).toISOString();
      } else if (DATE_FIELDS.has(k) && isEpochMs(v)) {
        // Unregistered table + SQLite INTEGER ms timestamp — still normalize.
        v = new Date(v).toISOString();
      } else if (DATE_FIELDS.has(k) && isPgTimestampString(v)) {
        // Unregistered table + postgres.js timestamptz — still normalize.
        v = pgTimestampToIso(v);
      } else if (DATE_FIELDS.has(k) && isSqlTimestampString(v)) {
        // Unregistered table + MariaDB/MySQL datetime — still normalize.
        v = sqlTimestampToIso(v);
      } else if (JSON_FIELDS.has(k)) {
        v = normalizeJsonFieldValue(v, options);
        // A `data` blob is merged into the root by `flattenDataColumn` (returns true) and
        // must not be copied back as a raw nested object; every other key is copied below.
        // Snapshot tables keep the parsed blob nested instead.
        if (nestedData) {
          result[k] = v;
          continue;
        }
        if (flattenDataColumn(result, k, v)) continue;
      }
      result[k] = v;
    }
  }

  coerceBooleanCols(result, table, bools);

  return result;
}

/**
 * Schema-aware row converter — only touches known date/JSON columns.
 * For registered tables it dispatches to the pre-compiled per-table converter
 * (C3); for unregistered tables it falls back to full-key iteration (backward
 * compatible).
 */
export function convertDatesToISO(
  row: any,
  options?: {
    mariaDoubleParseJson?: boolean;
    table?: string;
    inPlace?: boolean;
    skipJson?: boolean;
  },
  cachedMeta?: DateConversionMeta,
): any {
  if (!row) return row;
  if (Array.isArray(row)) {
    return convertArrayDatesToISO(row, options);
  }

  const meta = cachedMeta ?? resolveDateConversionMeta(options?.table, options?.skipJson === true);
  const skipJson = options?.skipJson === true;
  const plan = getCompiledRowPlan(meta, skipJson);
  if (plan !== null) {
    return options?.inPlace ? plan.inPlace(row) : plan.copy(row);
  }
  return convertDatesToISOGeneric(row, meta, skipJson, options?.inPlace === true, options);
}

export const convertArrayDatesToISO = (
  rows: any[],
  options?: {
    mariaDoubleParseJson?: boolean;
    table?: string;
    inPlace?: boolean;
    skipJson?: boolean;
  },
) => {
  if (!rows || rows.length === 0) return [];
  const meta = resolveDateConversionMeta(options?.table, options?.skipJson === true);
  const skipJson = options?.skipJson === true;
  const plan = getCompiledRowPlan(meta, skipJson);
  if (plan !== null) {
    // Compiled per-table converter: direct field assignment, no per-row plan
    // re-derivation. A null hole in the array stays a null hole.
    const convert = options?.inPlace ? plan.inPlace : plan.copy;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r === null || r === undefined) continue;
      rows[i] = convert(r);
    }
    return rows;
  }
  const resolvedOpts = meta.table !== options?.table ? { ...options, table: meta.table } : options;
  if (resolvedOpts?.inPlace) {
    for (let i = 0; i < rows.length; i++) {
      rows[i] = convertDatesToISO(rows[i], resolvedOpts, meta);
    }
    return rows;
  }
  return rows.map((r) => convertDatesToISO(r, resolvedOpts, meta));
};

export function convertISOToDates(
  data: any,
  options?: { mariaDoubleParseJson?: boolean; table?: string; inPlace?: boolean },
): any {
  if (!data) return data;
  if (Array.isArray(data)) {
    if (options?.inPlace) {
      for (let i = 0; i < data.length; i++) {
        data[i] = convertISOToDates(data[i], options);
      }
      return data;
    }
    return data.map((d) => convertISOToDates(d, options));
  }

  const result: any = options?.inPlace ? data : Object.assign({}, data);
  const table = options?.table;
  const hasSchema = table ? _tableDateCols.has(table) : false;
  const dateCols = hasSchema && table ? getTableDateColumns(table) : null;
  const jsonCols = hasSchema && table ? getTableJsonColumns(table) : null;

  if (dateCols && dateCols.length > 0) {
    for (let i = 0; i < dateCols.length; i++) {
      const key = dateCols[i];
      const val = result[key];
      if (typeof val === "string" && val.length > 5) {
        result[key] = isoDateStringToDate(val as any);
      } else if (val && typeof val === "object" && typeof (val as any).getTime === "function") {
        result[key] = new Date((val as any).getTime());
      }
    }
  }

  if (jsonCols && jsonCols.length > 0) {
    for (let i = 0; i < jsonCols.length; i++) {
      const key = jsonCols[i];
      const val = result[key];
      if (val !== null && typeof val === "object") {
        result[key] = Array.isArray(val) ? JSON.stringify(val) : val;
      }
    }
  }

  if (!dateCols) {
    // No schema: fallback to full iteration
    for (const key in result) {
      if (!Object.prototype.hasOwnProperty.call(result, key)) continue;
      const val = result[key];
      if (DATE_FIELDS.has(key)) {
        if (typeof val === "string" && val.length > 5) {
          result[key] = isoDateStringToDate(val as any);
        } else if (val && typeof val === "object" && typeof (val as any).getTime === "function") {
          result[key] = new Date((val as any).getTime());
        }
      } else if (JSON_FIELDS.has(key) && val !== null && typeof val === "object") {
        result[key] = Array.isArray(val) ? JSON.stringify(val) : val;
      }
    }
  }

  return result;
}

/**
 * Convert ISO-8601 date text back to `Date` objects for a **raw Drizzle**
 * `.values()` / `.set()` write — never for the adapter's raw-SQL bind path.
 *
 * ISO-bind dialects (PostgreSQL, `persistTimestampsAsDate === false`) get ISO
 * *text* out of `prepareValues`, but Drizzle's timestamp column mapping calls
 * `value.toISOString()` with no type guard. Handing that text to a raw Drizzle
 * write therefore throws `e.toISOString is not a function` (minified
 * `PgTimestamp.mapToDriverValue`), which silently killed every job dispatch:
 * the background job queue's first poll failed to create `publish-scheduled`
 * and `session-cleanup` jobs.
 *
 * Only parseable date text is converted — a `lastError` message (registered as
 * a date column) or any other non-date string is left as-is. JSON columns stay
 * untouched: Drizzle's json mapper serializes them itself, so converting here
 * would double-encode arrays on PostgreSQL.
 */
export function convertIsoDatesForDrizzleWrite<T extends Record<string, any>>(
  values: T,
  table?: string,
): T;
export function convertIsoDatesForDrizzleWrite<T extends Record<string, any>>(
  values: T[],
  table?: string,
): T[];
export function convertIsoDatesForDrizzleWrite<T extends Record<string, any>>(
  values: T | T[],
  table?: string,
): T | T[] {
  if (!values || typeof values !== "object") return values;
  if (Array.isArray(values)) {
    for (let i = 0; i < values.length; i++) {
      convertIsoDatesForDrizzleWrite(values[i], table);
    }
    return values;
  }
  const registeredCols = table ? getTableDateColumns(table) : undefined;
  const cols = registeredCols && registeredCols.length > 0 ? registeredCols : DATE_FIELDS;
  for (const key of cols) {
    const val = (values as Record<string, any>)[key];
    if (typeof val !== "string" || val.length <= 5) continue;
    const ts = Date.parse(val);
    if (!Number.isNaN(ts)) (values as Record<string, any>)[key] = new Date(ts);
  }
  return values;
}

export function createPagination<T>(
  items: T[],
  options: PaginationOptions = {},
): PaginatedResult<T> {
  const page = options.page || 1;
  const pageSize = options.limit || 25;
  const total = items.length;
  return {
    items: items.slice((page - 1) * pageSize, page * pageSize),
    total,
    page,
    pageSize,
    hasNextPage: page * pageSize < total,
    hasPreviousPage: page > 1,
  };
}

export const convertUserToISO = convertDatesToISO;
export const convertSessionToISO = convertDatesToISO;

export const parseJsonField = <T = any>(v: any, fallback?: T): T => {
  if (typeof v === "string" && v.length > 0) {
    const c = v.charCodeAt(0);
    if (c === 123 || c === 91 || c === 34) {
      try {
        let parsed: unknown = v;
        for (let i = 0; i < 3; i++) {
          const next = JSON.parse(parsed as string);
          if (next === parsed) break;
          parsed = next;
          if (typeof parsed !== "string") break;
        }
        return parsed as T;
      } catch {
        return (fallback !== undefined ? fallback : v) as T;
      }
    }
  }
  return (v !== undefined && v !== null ? v : fallback !== undefined ? fallback : v) as T;
};

// ============================================================================
// TENANT FILTER LOGIC (centralized)
// ============================================================================

/**
 * Caller-supplied row predicate. The automatic live-row clause
 * `{ isDeleted: { $ne: true } }` does not count — a delete with only that
 * clause still matches every live row.
 */
export function queryHasPredicate(query: unknown): boolean {
  if (!query || typeof query !== "object") return false;
  const record = query as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (key === "isDeleted") {
      const value = record[key];
      if (
        value !== null &&
        typeof value === "object" &&
        (value as { $ne?: unknown }).$ne === true &&
        Object.keys(value as object).length === 1
      ) {
        continue;
      }
    }
    return true;
  }
  return false;
}

export const UNFILTERED_DELETE_MESSAGE =
  "Refusing deleteMany with no row filter. Pass confirmWipe: true to affect every row.";

/** Throws when a delete would run with no row predicate and no explicit wipe. */
export function assertFilteredDelete(hasFilter: boolean, confirmWipe?: boolean): void {
  if (!hasFilter && confirmWipe !== true) {
    throw new Error(UNFILTERED_DELETE_MESSAGE);
  }
}

export function shouldBypassTenantCheck(options?: BaseQueryOptions): boolean {
  return hasTenantBypass(options);
}

export function getEffectiveTenantId(options?: BaseQueryOptions): DatabaseId | null | undefined {
  const t = options?.tenantId;
  if (t === undefined || t === "global") return undefined;
  return t as DatabaseId | null;
}

export function getTenantCondition(tenantCol: any, options?: BaseQueryOptions): any {
  if (shouldBypassTenantCheck(options)) return undefined;
  const tenantId = getEffectiveTenantId(options);
  if (tenantId === undefined) return undefined;
  if (tenantId === null) return isNull(tenantCol);
  return eq(tenantCol, tenantId);
}

/**
 * Apply tenant predicate + fail-closed MULTI_TENANT check (SQL/Mongo parity).
 * Single-tenant / bypass paths: near-zero cost.
 */
export function applyTenantFilter(
  conditions: any[],
  tenantCol: any,
  options?: BaseQueryOptions,
): any[] {
  assertTenantContext(options, "sql.applyTenantFilter");
  if (!tenantCol) return conditions;
  const cond = getTenantCondition(tenantCol, options);
  if (cond) conditions.push(cond);
  return conditions;
}

export function applyTenantFilterToObject<T extends Record<string, unknown>>(
  conditions: T,
  options?: BaseQueryOptions,
): T {
  assertTenantContext(options, "sql.applyTenantFilterToObject");
  if (shouldBypassTenantCheck(options)) return conditions;
  const tenantId = getEffectiveTenantId(options);
  if (tenantId === undefined) return conditions;
  return { ...conditions, tenantId } as T;
}

export function applyTenantFilterToMongoQuery<T extends Record<string, unknown>>(
  query: T,
  options?: BaseQueryOptions,
): T {
  assertTenantContext(options, "mongo.applyTenantFilter");
  if (shouldBypassTenantCheck(options)) return query;
  const tenantId = getEffectiveTenantId(options);
  if (tenantId === undefined) return query;
  if ((query as any).tenantId === tenantId) return query;
  return { ...query, tenantId } as T;
}

/**
 * Validate a SQL identifier before embedding in raw SQL (column/JSON key names).
 * Never use for values — bind those as parameters instead.
 *
 * Also enforces Postgres's NAMEDATALEN (63) identifier limit: PG silently
 * truncates longer identifiers, which can collide two distinct names onto one
 * column (PayloadCMS ea0d69d class). 63 is the strictest bound across
 * supported dialects (MySQL 64, SQLite unbounded), so failing here keeps all
 * adapters consistent and fails at DDL time instead of on silent truncation.
 */
const _safeSqlIdentifierSet = new Set<string>();
const SAFE_SQL_IDENTIFIER_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Physical columns present on every collection and core table — skip regex after the type check. */
const COMMON_SQL_IDENTIFIERS = new Set([
  "_id",
  "id",
  "tenantId",
  "status",
  "data",
  "createdAt",
  "updatedAt",
  "createdBy",
  "updatedBy",
  "isDeleted",
  "slug",
  "locale",
  "collection",
  "publishedAt",
  "title",
  "name",
  "email",
  "role",
  "roles",
  "roleIds",
  "permissions",
  "token",
  "expires",
  "type",
  "metadata",
  "schema",
  "order",
  "key",
  "value",
  "description",
  "content",
  "tags",
  "path",
  "category",
  "translations",
  "thumbnails",
  "version",
  "author",
  "userId",
  "user_id",
  "mimeType",
  "size",
  "width",
  "height",
  "alt",
  "url",
  "folder",
  "folderId",
]);

export function assertSafeSqlIdentifier(name: string, label = "field"): string {
  if (typeof name !== "string") {
    throw new Error(`Invalid SQL identifier for ${label}: ${String(name)}`);
  }
  if (COMMON_SQL_IDENTIFIERS.has(name) || _safeSqlIdentifierSet.has(name)) return name;
  if (!SAFE_SQL_IDENTIFIER_REGEX.test(name)) {
    throw new Error(`Invalid SQL identifier for ${label}: ${String(name)}`);
  }
  if (name.length > 63) {
    throw new Error(
      `SQL identifier for ${label} exceeds 63 chars (Postgres NAMEDATALEN) and would be silently truncated: ${name.slice(0, 40)}… (${name.length} chars)`,
    );
  }
  if (_safeSqlIdentifierSet.size < 4096) {
    _safeSqlIdentifierSet.add(name);
  }
  return name;
}

/** Coerce + validate numeric amount for atomicIncrement-style SQL. */
export function assertFiniteAmount(amount: number | string): number {
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) {
    throw new Error(`atomicIncrement amount must be a finite number, got: ${String(amount)}`);
  }
  return n;
}

/**
 * Tenant WHERE fragment for raw SQL paths.
 *
 * Prefer `parameterized: true` (default) and pass `params` to the driver —
 * never interpolate untrusted tenant IDs into SQL strings.
 *
 * Placeholders:
 * - mysql / sqlite → `?`
 * - postgres → `$N` starting at `paramIndex` (default 1)
 */
const EMPTY_TENANT_CLAUSE: { sql: string; params: string[] } = Object.freeze({
  sql: "",
  params: [],
});

export function buildRawTenantClause(
  options?: BaseQueryOptions,
  dialect: "mysql" | "postgres" | "sqlite" = "sqlite",
  opts: { parameterized?: boolean; paramIndex?: number } = {},
): { sql: string; params: string[] } {
  if (hasTenantBypass(options)) {
    return EMPTY_TENANT_CLAUSE;
  }
  const tenantId = getEffectiveTenantId(options);
  if (tenantId === undefined) {
    return EMPTY_TENANT_CLAUSE;
  }
  const col = dialect === "mysql" ? "`tenantId`" : `"tenantId"`;
  // Canonical global scope (tenantId: null) must pin to NULL rows, not skip the
  // predicate — the old `!options?.tenantId` short-circuit treated null (global)
  // and undefined (unset) identically, so raw SQL read/write paths could span
  // tenants. Mirrors getTenantCondition: null → IS NULL.
  if (tenantId === null) {
    return { sql: ` AND ${col} IS NULL`, params: [] };
  }
  const parameterized = opts.parameterized !== false;
  if (parameterized) {
    if (dialect === "postgres") {
      const idx = opts.paramIndex ?? 1;
      return { sql: ` AND ${col} = $${idx}`, params: [String(tenantId)] };
    }
    return { sql: ` AND ${col} = ?`, params: [String(tenantId)] };
  }
  // Legacy literal path — quote-escape only (avoid for new code)
  const id = String(tenantId).replace(/'/g, "''");
  return { sql: ` AND ${col} = '${id}'`, params: [] };
}

/**
 * Checks if all updates in a batch share identical data payload keys and values,
 * enabling single-query optimizations (e.g. UPDATE ... WHERE _id IN (...)).
 */
export function sameBatchPayload<T>(
  updates: Array<{ data?: Partial<T> | Record<string, unknown> }>,
): boolean {
  if (updates.length <= 1) return true;
  const first = updates[0]?.data as Record<string, unknown> | undefined;
  if (!first) return true;
  const keys = Object.keys(first);
  for (let i = 1; i < updates.length; i++) {
    const next = updates[i]?.data as Record<string, unknown> | undefined;
    if (!next || Object.keys(next).length !== keys.length) return false;
    for (const key of keys) {
      if (next[key] !== first[key]) return false;
    }
  }
  return true;
}
