/**
 * @file src/databases/core/page-utils.ts
 * @description
 * Shared pure helpers for findPage (limit+1 hasMore), keyset cursors, count modes,
 * and the list-body/write dependency model that lets the write path skip cached
 * collection list bodies a write provably cannot affect. Used by SQL and Mongo
 * adapters so product semantics stay engine-agnostic.
 *
 * ### Features:
 * - empty-filter detection (zero Object.keys allocation path)
 * - estimate eligibility for count(mode)
 * - opaque keyset cursor encode/decode (id + optional sort field)
 * - merge keyset into Mongo-style query filters (SQL mapQuery understands $lt/$gt/$or/$and)
 * - limit+1 → FindPageResult slicing
 * - list-body dependency parsing (`filter`/`sort`/`fields`) and conservative
 *   `bodyAffectedByWrite()` eviction verdict
 */

import type { BaseEntity, CountMode, FindPageResult } from "../db-interface";
import { isMultiTenantMode } from "@src/utils/security/safe-query";

/** True when the caller supplied no filter keys (empty object / null / undefined). */
export function isEmptyQueryFilter(query: unknown): boolean {
  if (query === undefined || query === null) return true;
  if (typeof query !== "object" || Array.isArray(query)) return false;
  for (const _k in query as object) {
    if (Object.hasOwn(query as object, _k)) return false;
  }
  return true;
}

/**
 * Whether count may use metadata/stats estimate instead of exact scan.
 * Estimate is only safe for unfiltered, untenanted, non-soft-delete-scoped calls —
 * otherwise multi-tenant isolation would return the wrong cardinality.
 */
export function shouldUseEstimateCount(
  query: unknown,
  options?: {
    mode?: CountMode;
    tenantId?: string | null;
    includeDeleted?: boolean;
  },
): boolean {
  const mode = options?.mode ?? "auto";
  if (mode === "exact") return false;
  if (mode !== "estimate" && mode !== "auto") return false;
  if (!isEmptyQueryFilter(query)) return false;
  // Multi-tenant mode and explicit global scope (`tenantId: null`) must never
  // return whole-table metadata estimates — otherwise cross-tenant counts leak.
  if (isMultiTenantMode()) return false;
  if (options?.tenantId === null) return false;
  // Tenant-scoped counts must be exact (or cached) — never whole-table stats.
  if (options?.tenantId !== undefined && options.tenantId !== "") {
    return false;
  }
  if (options?.includeDeleted) return false;
  return true;
}

export const DEFAULT_PAGE_SIZE = 50;

/** Opaque keyset payload (encoded into nextCursor). */
export interface PageCursorPayload {
  /** Last row `_id` */
  id: string;
  /** Sort field when not pure `_id` keyset */
  f?: string;
  /** Sort field value at the cursor row */
  v?: string | number | boolean | null;
  /** Sort direction (default desc) */
  d?: "asc" | "desc";
}

export interface ResolvedPageSort {
  field: string;
  direction: "asc" | "desc";
}

/**
 * Canonical sort-direction normalizer shared by every adapter path.
 *
 * Accepts the wire form (`"asc"`/`"ASC"`) and the Mongo-style numeric form
 * (`1` = ascending) that `withIdTiebreaker`/`defaultPageSortOption` emit and
 * that mongoose consumes natively. The SQL emitters previously treated anything
 * that was not exactly `"asc"` as DESC, so `{ status: 1 }` ordered DESC while
 * Mongo and the keyset cursors ordered ASC — page N+1 then repeated page N.
 * Unknown values keep the historical DESC default.
 */
export function normalizeSortDirection(direction: unknown): "asc" | "desc" {
  return direction === 1 || direction === "asc" || direction === "ASC" ? "asc" : "desc";
}

/** Normalize FindOptions.sort into a single primary field + direction. */
export function resolvePageSort(sort?: unknown): ResolvedPageSort {
  if (!sort) return { field: "_id", direction: "desc" };
  if (typeof sort === "string") {
    const desc = sort.startsWith("-");
    return { field: desc ? sort.slice(1) : sort, direction: desc ? "desc" : "asc" };
  }
  if (Array.isArray(sort) && sort.length > 0) {
    const first = sort[0] as any;
    if (typeof first === "string") {
      const desc = first.startsWith("-");
      return { field: desc ? first.slice(1) : first, direction: desc ? "desc" : "asc" };
    }
    if (Array.isArray(first) && first.length >= 1) {
      const field = String(first[0]);
      const direction = normalizeSortDirection(first[1]);
      return { field, direction };
    }
    if (first && typeof first === "object") {
      const field = String(first.field ?? first.column ?? "_id");
      const direction =
        first.direction === "asc" || first.dir === "asc" || first.order === "asc" ? "asc" : "desc";
      return { field, direction };
    }
  }
  if (typeof sort === "object" && sort !== null && !Array.isArray(sort)) {
    for (const field in sort as Record<string, unknown>) {
      if (!Object.hasOwn(sort, field)) continue;
      const dir = (sort as Record<string, unknown>)[field];
      const direction = normalizeSortDirection(dir);
      return { field, direction };
    }
  }
  return { field: "_id", direction: "desc" };
}

/**
 * Stable default sort for keyset pagination when caller omits sort.
 * `updatedAt` desc (most recently updated first) — the universal CMS list
 * default and the only default served directly by the (tenantId, updatedAt)
 * composite index on all SQL engines (no temp B-tree sort / filesort).
 * The keyset cursor carries the sort-field value + `_id` tiebreaker, so the
 * non-unique `updatedAt` ordering stays seek-stable across pages.
 */
export function defaultPageSortOption(): { updatedAt: -1 } {
  return { updatedAt: -1 };
}

/**
 * Deterministic default order for a plain (non-keyset) list read.
 *
 * Without an explicit ORDER BY every engine may serve the same logical SELECT
 * from different access paths (covering index vs table scan), so two callers of
 * the same query — the SDK's `findMany` and the Direct-to-Wire list statement —
 * can receive *different LIMIT windows*, not merely a different order, and
 * OFFSET pagination becomes non-deterministic. `updatedAt` desc + `_id` desc is
 * the same order the keyset default uses, is total (`_id` is unique) and rides
 * the `(tenantId, updatedAt, _id)` composite index on every SQL engine, so the
 * ORDER BY costs no temp sort. The list wire plane compiles the same ORDER BY
 * into its statement, which is what makes wire-vs-domain byte parity provable.
 */
export function defaultListSortOption(): [string, "desc"][] {
  return [
    ["updatedAt", "desc"],
    ["_id", "desc"],
  ];
}

/**
 * True when a list read uses the deterministic default order
 * (`updatedAt desc`, optionally followed by `_id desc`).
 *
 * This is the one sort shape whose covering index cannot be derived from a
 * field's `indexed` flag, and the only one applied by the SDK rather than
 * requested by the caller. Adapters use it to provision the tenant-less
 * `(updatedAt DESC, _id DESC)` index: the tenant-prefixed twin only serves this
 * order when the compiled query carries a tenant equality, which single-tenant
 * deployments never emit. Measured on 215k rows: seq scan + top-N sort 60.8ms
 * vs index scan 0.022ms.
 */
export function isDefaultListSort(sort: unknown): boolean {
  const entries: Array<[string, "asc" | "desc"]> = [];
  const push = (field: unknown, direction: unknown): void => {
    if (typeof field !== "string" || !field) return;
    const asc = direction === "asc" || direction === 1 || String(direction).toLowerCase() === "asc";
    entries.push([field, asc ? "asc" : "desc"]);
  };

  if (Array.isArray(sort)) {
    for (const item of sort) {
      if (Array.isArray(item) && item.length >= 2) push(item[0], item[1]);
      else if (item && typeof item === "object") {
        for (const [field, direction] of Object.entries(item)) push(field, direction);
      }
    }
  } else if (sort && typeof sort === "object") {
    for (const [field, direction] of Object.entries(sort)) push(field, direction);
  } else if (typeof sort === "string") {
    if (sort.startsWith("-")) push(sort.slice(1), "desc");
    else push(sort, "asc");
  }

  const first = entries[0];
  if (!first || first[0] !== "updatedAt" || first[1] !== "desc") return false;
  const second = entries[1];
  return second === undefined || (second[0] === "_id" && second[1] === "desc");
}

/**
 * Appends the deterministic `_id` tiebreaker to a sort spec so keyset
 * pagination stays seek-stable.
 *
 * `mergeKeysetFilter` emits a compound (field, _id) cursor — that contract
 * only holds when the ORDER BY uses the SAME secondary `_id` direction. Rows
 * sharing a non-unique sort value (e.g. `updatedAt` set to one timestamp by a
 * bulk seed) previously came back in arbitrary order, so page N+1 overlapped
 * page N (or silently skipped rows). Pure `_id` sorts are already unique and
 * pass through unchanged.
 *
 * The direction is deliberately keyed to the PRIMARY (first) sort key, not the
 * last: `mergeKeysetFilter` compares `_id` with `cursor.d` — the primary key's
 * direction — so the emitted ORDER BY tiebreak must follow the primary or the
 * compound seek would walk the wrong way within a tie group.
 */
export function withIdTiebreaker(sort: unknown): unknown {
  const primary = resolvePageSort(sort);
  if (primary.field === "_id") return sort;
  const secondary = primary.direction === "asc" ? { _id: 1 } : { _id: -1 };
  if (Array.isArray(sort)) {
    // Tuples / objects array — append the secondary tuple.
    const tuple = primary.direction === "asc" ? ["_id", "asc"] : ["_id", "desc"];
    return [...sort, tuple];
  }
  if (typeof sort === "string") {
    // "-field"/"field" shorthand — convert to an explicit two-key object.
    return primary.direction === "asc"
      ? { [primary.field]: 1, _id: 1 }
      : { [primary.field]: -1, _id: -1 };
  }
  if (sort && typeof sort === "object") {
    return { ...(sort as Record<string, unknown>), ...secondary };
  }
  return { ...(sort as Record<string, unknown>), ...secondary };
}

export function encodePageCursor(payload: PageCursorPayload): string {
  // 🚀 Fast-path: Compact delimited encoding for standard id-only cursors (avoids JSON.stringify)
  if (!payload.f && payload.v === undefined) {
    const dir = payload.d === "asc" ? "a" : "d";
    const compact = `k1:${dir}:${payload.id}`;
    if (typeof Buffer !== "undefined") {
      return Buffer.from(compact, "utf8").toString("base64url");
    }
    const b64 = btoa(unescape(encodeURIComponent(compact)));
    return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // 🚀 Fast-path: Compact delimited encoding for single-field sorted cursors (avoids JSON.stringify)
  if (payload.f && payload.id) {
    const dir = payload.d === "asc" ? "a" : "d";
    const v = payload.v;
    let typeTag = "0";
    let encVal = "";
    if (typeof v === "string") {
      typeTag = "s";
      encVal = encodeURIComponent(v);
    } else if (typeof v === "number") {
      typeTag = "n";
      encVal = String(v);
    } else if (typeof v === "boolean") {
      typeTag = "b";
      encVal = v ? "1" : "0";
    }

    if (typeTag !== "0" || v === null || v === undefined) {
      const compact = `k2:${dir}:${payload.f}:${typeTag}:${encVal}:${payload.id}`;
      if (typeof Buffer !== "undefined") {
        return Buffer.from(compact, "utf8").toString("base64url");
      }
      const b64 = btoa(unescape(encodeURIComponent(compact)));
      return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }
  }

  const json = JSON.stringify(payload);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(json, "utf8").toString("base64url");
  }
  // Browser / edge fallback
  const b64 = btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodePageCursor(cursor: string | undefined | null): PageCursorPayload | null {
  if (!cursor || typeof cursor !== "string") return null;
  try {
    let raw: string;
    if (typeof Buffer !== "undefined") {
      raw = Buffer.from(cursor, "base64url").toString("utf8");
    } else {
      const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
      raw = decodeURIComponent(escape(atob(b64)));
    }

    // 🚀 Fast-path: Compact delimited decode (avoids JSON.parse)
    if (raw.startsWith("k1:")) {
      const secondColon = raw.indexOf(":", 3);
      if (secondColon !== -1) {
        const dirCode = raw.slice(3, secondColon);
        const id = raw.slice(secondColon + 1);
        if (id) {
          return { id, d: dirCode === "a" ? "asc" : "desc" };
        }
      }
    }

    if (raw.startsWith("k2:")) {
      const parts = raw.split(":");
      if (parts.length >= 6) {
        const dirCode = parts[1];
        const f = parts[2];
        const typeTag = parts[3];
        const encVal = parts[4];
        const id = parts.slice(5).join(":");
        if (id && f) {
          let v: string | number | boolean | null | undefined = undefined;
          if (typeTag === "s") {
            v = decodeURIComponent(encVal);
          } else if (typeTag === "n") {
            const num = Number(encVal);
            v = Number.isNaN(num) ? encVal : num;
          } else if (typeTag === "b") {
            v = encVal === "1";
          } else if (typeTag === "0") {
            v = null;
          }
          return {
            id,
            f,
            v,
            d: dirCode === "a" ? "asc" : "desc",
          };
        }
      }
    }

    const parsed = JSON.parse(raw) as PageCursorPayload;
    if (!parsed || typeof parsed.id !== "string" || !parsed.id) return null;
    return parsed;
  } catch {
    // Legacy plain _id cursor (pre-keyset)
    if (/^[a-zA-Z0-9_-]{6,128}$/.test(cursor)) {
      return { id: cursor, d: "desc" };
    }
    return null;
  }
}

/**
 * Merge a decoded keyset cursor into a Mongo-style filter.
 * mapQuery on SQL and Mongo both understand $lt/$gt/$or/$and.
 */
export function mergeKeysetFilter(
  query: Record<string, unknown> | undefined | null,
  cursor: PageCursorPayload,
): Record<string, unknown> {
  const base =
    query && typeof query === "object" && !Array.isArray(query)
      ? { ...(query as Record<string, unknown>) }
      : {};
  const direction = cursor.d === "asc" ? "asc" : "desc";
  const cmp = direction === "asc" ? "$gt" : "$lt";
  const field = cursor.f && cursor.f !== "_id" ? cursor.f : "_id";

  let keyset: Record<string, unknown>;
  if (field === "_id") {
    keyset = { _id: { [cmp]: cursor.id } };
  } else {
    // (field, _id) compound keyset — tie-break on _id
    const fieldCmp = { [field]: { [cmp]: cursor.v } };
    const tie = {
      $and: [{ [field]: cursor.v }, { _id: { [cmp]: cursor.id } }],
    };
    keyset = { $or: [fieldCmp, tie] };
  }

  if (isEmptyQueryFilter(base)) return keyset;
  return { $and: [base, keyset] };
}

/**
 * Build a FindPageResult from a limit+1 row fetch.
 * Pure — no DB access.
 */
export function buildFindPageResult<T extends BaseEntity>(
  rows: T[],
  pageSize: number,
  totalMeta?: { total: number; estimated: boolean },
  sort?: ResolvedPageSort,
): FindPageResult<T> {
  const size = pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  const hasMore = rows.length > size;
  const items = hasMore ? rows.slice(0, size) : rows;
  const last = items.length > 0 ? items[items.length - 1] : undefined;

  let nextCursor: string | undefined;
  if (hasMore && last && (last as any)._id !== undefined && (last as any)._id !== null) {
    const field = sort?.field ?? "_id";
    const direction = sort?.direction ?? "desc";
    const payload: PageCursorPayload = {
      id: String((last as any)._id),
      d: direction,
    };
    if (field !== "_id") {
      payload.f = field;
      payload.v = (last as any)[field] ?? null;
    }
    nextCursor = encodePageCursor(payload);
  }

  const result: FindPageResult<T> = {
    items,
    hasMore,
    pageSize: size,
  };
  if (nextCursor !== undefined) result.nextCursor = nextCursor;
  if (totalMeta) {
    result.total = totalMeta.total;
    if (totalMeta.estimated) result.totalEstimated = true;
  }
  return result;
}

// ─── List-body / write dependency model ───
export interface ListBodyDependency {
  /** True when the request carried no filter (the body contains every row in the collection). */
  unfiltered: boolean;
  /** Top-level or dotted fields referenced by the filter (dotted paths keep their first segment). */
  filterFields: string[];
  /**
   * Flat equality map when EVERY clause is a scalar, `{ $eq: v }` or `{ $in: [...scalars] }`
   * (optionally wrapped in a top-level `$and`). `null` when any clause uses another operator,
   * is `$or`/`$nor`, or nests deeper — callers must then stay conservative.
   */
  equality: Record<string, string | string[]> | null;
  /** Sort fields in order, direction markers (`-`, `+`) stripped. */
  sortFields: string[];
  /** Projected fields when `fields=` was supplied; `null` when the body selects every field. */
  projectedFields: string[] | null;
  /** False when the dependency cannot be reasoned about (see `equality === null`). */
  precise: boolean;
}

/** The three mutating operations whose effect a list body must survive. */
export type WriteKind = "create" | "update" | "delete";

/** One write, described in the terms the dependency model compares against. */
export interface WriteChange {
  kind: WriteKind;
  /** Fields whose value changed. create/delete: every field present on the row; update: the patch keys. */
  changedFields: readonly string[];
  /** Row as it was before an update/delete (create: undefined). */
  rowBefore?: Record<string, unknown> | null;
  /** Row as it is after a create/update (delete: undefined). */
  rowAfter?: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Primitive helpers (module-private; no `any`, no imports)
// ---------------------------------------------------------------------------

/** Values a flat equality map can carry: anything `String()` round-trips faithfully. */
function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** Distinguishes a JSON object from arrays and `null` (both `typeof "object"`). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `meta.status` → `meta`; a plain field name is its own head. */
function headSegment(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

/**
 * Read a (possibly dotted) field off a row: `a.b` reads `row.a?.b`.
 * A segment that is not a plain object ends the walk with `undefined`, which is
 * what the storage layer would yield for a missing nested field.
 */
function readFieldPath(row: Record<string, unknown>, path: string): unknown {
  if (!path.includes(".")) return row[path];
  let current: unknown = row;
  for (const segment of path.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

/**
 * True when two field paths can refer to the same stored value: they are equal,
 * or one is a dotted descendant of the other (`meta` vs `meta.status`). A patch of
 * `meta` rewrites every field below it, and a filter on `meta` reads all of them.
 */
function pathsConflict(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);
}

/** True when any field of `fields` overlaps any field of `changed`. */
function intersects(fields: readonly string[], changed: readonly string[]): boolean {
  for (const field of fields) {
    for (const entry of changed) {
      if (pathsConflict(field, entry)) return true;
    }
  }
  return false;
}

/** Structural equality for the two shapes a flat equality entry can hold. */
function sameEquality(left: string | string[], right: string | string[]): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }
  return left === right;
}

// ---------------------------------------------------------------------------
// Query-string parsing
// ---------------------------------------------------------------------------

/** Intermediate result of parsing the `filter` parameter. */
interface ParsedFilter {
  unfiltered: boolean;
  filterFields: string[];
  equality: Record<string, string | string[]> | null;
  precise: boolean;
}

/**
 * Collect the head segment of every field referenced by the filter, in encounter
 * order and without duplicates. Descends only through `$`-prefixed operator keys
 * (`$and`/`$or`/`$nor`/`$not`), never into a field's own value: `{ meta: { … } }`
 * references the field `meta`, not the keys of the compared document.
 */
function collectFilterFields(
  filter: Record<string, unknown>,
  out: string[],
  seen: Set<string>,
): void {
  for (const [key, value] of Object.entries(filter)) {
    if (key.startsWith("$")) {
      const branches = Array.isArray(value) ? value : [value];
      for (const branch of branches) {
        if (isPlainObject(branch)) collectFilterFields(branch, out, seen);
      }
      continue;
    }
    const head = headSegment(key);
    if (!head || seen.has(head)) continue;
    seen.add(head);
    out.push(head);
  }
}

/**
 * Reduce one clause value to its flat equality form, or `null` when the operator
 * (or the value shape) is outside the model — `$ne`, `$gt`, `$regex`, `$exists`,
 * a nested document, an array of documents, …
 */
function resolveEqualityValue(value: unknown): string | string[] | null {
  if (isScalar(value)) return String(value);
  if (!isPlainObject(value)) return null;

  const operators = Object.keys(value);
  if (operators.length !== 1) return null;

  const operator = operators[0];
  if (operator === "$eq") {
    const operand = value[operator];
    return isScalar(operand) ? String(operand) : null;
  }
  if (operator === "$in") {
    const operand = value[operator];
    if (!Array.isArray(operand)) return null;
    const members: string[] = [];
    for (const member of operand) {
      // `$in` with a non-scalar member (null, document, nested operator) is not
      // representable as a string list, so the whole clause drops to imprecise.
      if (!isScalar(member)) return null;
      members.push(String(member));
    }
    return members;
  }
  return null;
}

/** Dependency-shaped "nothing was filtered" result, shared by every empty-filter spelling. */
function unfilteredResult(): ParsedFilter {
  return { unfiltered: true, filterFields: [], equality: {}, precise: true };
}

/** Imprecise result — the caller must evict everything for this collection. */
function impreciseResult(filterFields: string[]): ParsedFilter {
  return { unfiltered: false, filterFields, equality: null, precise: false };
}

/**
 * Parse the JSON-encoded `filter` parameter.
 *
 * - absent / empty / `{}` / `{ $and: [] }` → unfiltered (an empty conjunction matches
 *   every row, so the body really does embed the whole collection),
 * - every clause a scalar, `{ $eq }` or `{ $in: [scalars] }` (optionally inside a
 *   top-level `$and`) → flat equality map,
 * - anything else (`$or`, `$nor`, `$ne`, `$gt`, `$regex`, nested docs, malformed JSON)
 *   → `precise: false`, `equality: null`.
 */
function parseFilter(raw: string | null): ParsedFilter {
  if (raw === null || raw.trim() === "") return unfilteredResult();

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    // Malformed filter JSON: the request itself is still cached under its raw
    // query string, so we cannot reason about it — never throw, stay conservative.
    return impreciseResult([]);
  }
  if (!isPlainObject(decoded)) return impreciseResult([]);

  const filterFields: string[] = [];
  collectFilterFields(decoded, filterFields, new Set<string>());

  // Flatten a top-level `$and` into the clause list; any other operator key at
  // this level is outside the model.
  const clauses: Record<string, unknown>[] = [];
  let precise = true;
  for (const [key, value] of Object.entries(decoded)) {
    if (key === "$and") {
      if (!Array.isArray(value)) {
        precise = false;
        continue;
      }
      for (const branch of value) {
        if (!isPlainObject(branch)) {
          precise = false;
          continue;
        }
        clauses.push(branch);
      }
      continue;
    }
    if (key.startsWith("$")) {
      precise = false;
      continue;
    }
    clauses.push({ [key]: value });
  }

  if (clauses.length === 0) {
    // `{}` or `{ $and: [] }` (nothing to constrain) — but a malformed `$and`
    // already marked the dependency imprecise, so keep that verdict.
    return precise ? unfilteredResult() : impreciseResult(filterFields);
  }

  const equality: Record<string, string | string[]> = {};
  let flat = precise;
  for (const clause of clauses) {
    for (const [field, value] of Object.entries(clause)) {
      if (field.startsWith("$")) {
        // Nested logical operator inside a clause (`$and`, `$or`, `$expr`, …).
        flat = false;
        continue;
      }
      const resolved = resolveEqualityValue(value);
      if (resolved === null) {
        flat = false;
        continue;
      }
      const existing = equality[field];
      if (existing !== undefined && !sameEquality(existing, resolved)) {
        // The same field constrained twice (`$and: [{status:"a"}, {status:"b"}]`)
        // has no single flat entry; leaving either value in place would be unsafe.
        flat = false;
        continue;
      }
      if (existing === undefined) equality[field] = resolved;
    }
  }

  return flat
    ? { unfiltered: false, filterFields, equality, precise: true }
    : impreciseResult(filterFields);
}

/** `-views` / `+title` / `views:desc` → `views` / `title` / `views`. */
function normalizeSortField(entry: string): string {
  let name = entry.trim();
  if (name.startsWith("-") || name.startsWith("+")) name = name.slice(1).trim();
  const colon = name.indexOf(":");
  if (colon > 0) name = name.slice(0, colon).trim();
  return name;
}

/**
 * Parse the `sort` parameter. The API sends it JSON-encoded, but `?sort=-views,title`
 * (a raw comma list) is also accepted; only a value that opens like JSON (`[`, `{`, `"`)
 * and then fails to decode is treated as malformed.
 */
function parseSort(raw: string | null): { fields: string[]; precise: boolean } {
  if (raw === null || raw.trim() === "") return { fields: [], precise: true };

  const trimmed = raw.trim();
  const looksJson = /^[[{"]/.test(trimmed);
  let decoded: unknown = trimmed;
  if (looksJson) {
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return { fields: [], precise: false };
    }
  }

  const fields: string[] = [];
  const push = (entry: string): void => {
    const name = normalizeSortField(entry);
    if (name && !fields.includes(name)) fields.push(name);
  };

  if (typeof decoded === "string") {
    for (const part of decoded.split(",")) push(part);
    return { fields, precise: true };
  }
  if (Array.isArray(decoded)) {
    let precise = true;
    for (const entry of decoded) {
      if (typeof entry === "string") push(entry);
      else precise = false;
    }
    return { fields, precise };
  }
  if (isPlainObject(decoded)) {
    // Mongo-style `{ views: -1 }` — key order is the sort order.
    for (const key of Object.keys(decoded)) push(key);
    return { fields, precise: true };
  }
  return { fields: [], precise: false };
}

/**
 * Parse the `fields` parameter into a projection.
 *
 * `null` means "the body selects every field", which is the conservative answer for
 * absent, empty, `*` and unparseable input — an all-field body goes stale on any write.
 */
function parseProjection(raw: string | null): { fields: string[] | null; precise: boolean } {
  if (raw === null || raw.trim() === "") return { fields: null, precise: true };

  const trimmed = raw.trim();
  if (trimmed === "*") return { fields: null, precise: true };

  let names: string[];
  if (trimmed.startsWith("[")) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return { fields: null, precise: false };
    }
    if (!Array.isArray(decoded)) return { fields: null, precise: false };
    names = [];
    for (const entry of decoded) {
      if (typeof entry !== "string") return { fields: null, precise: false };
      names.push(entry);
    }
  } else {
    names = trimmed.split(",");
  }

  const fields = names.map((name) => name.trim()).filter((name) => name.length > 0);
  // An empty projection and an absent one are the same body: every field.
  return { fields: fields.length > 0 ? fields : null, precise: true };
}

/**
 * Parse the query string of a collection list request into a dependency.
 *
 * `filter` and `sort` are JSON-encoded in this API (`?filter={"status":"published"}&sort=-views`);
 * a parse error never throws — it yields `precise: false`, `equality: null` and whatever
 * field names could be recovered (empty arrays are fine).
 */
export function parseListBodyDependency(searchParams: URLSearchParams): ListBodyDependency {
  const filter = parseFilter(searchParams.get("filter"));
  const sort = parseSort(searchParams.get("sort"));
  const projection = parseProjection(searchParams.get("fields"));

  const precise = filter.precise && sort.precise && projection.precise;

  return {
    unfiltered: filter.unfiltered,
    filterFields: filter.filterFields,
    // Invariant: `precise` ⇔ `equality` is a flat map. A malformed sort/fields
    // parameter means the body cannot be reasoned about, so the map is withheld.
    equality: precise ? filter.equality : null,
    sortFields: sort.fields,
    projectedFields: projection.fields,
    precise,
  };
}

// ---------------------------------------------------------------------------
// Write-vs-body reasoning
// ---------------------------------------------------------------------------

/**
 * True when `row` could match the equality map. Conservative: an unknown operator or a
 * value type we cannot compare returns `true` (assume it matches, so the caller evicts).
 *
 * - every entry must match (an empty map matches every row),
 * - `string[]` entries are `$in`: any listed scalar matches,
 * - a nullish row value never matches a scalar expectation (an absent field is a
 *   definite non-match, not an unknown),
 * - a container row value (document/array) is not comparable with `String()` — it is
 *   reported as a match so the caller evicts.
 */
export function rowMatchesEquality(
  equality: Record<string, string | string[]>,
  row: Record<string, unknown>,
): boolean {
  for (const [field, expected] of Object.entries(equality)) {
    const actual = readFieldPath(row, field);

    if (actual !== null && typeof actual === "object") {
      // Unknown container shape → assume match (conservative).
      return true;
    }

    if (Array.isArray(expected)) {
      if (expected.length === 0) return false; // `$in: []` matches nothing
      let matched = false;
      for (const candidate of expected) {
        if (actual !== undefined && actual !== null && String(actual) === candidate) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
      continue;
    }

    if (actual === undefined || actual === null) return false;
    if (String(actual) !== expected) return false;
  }
  return true;
}

/**
 * Decide whether a write can affect a cached body with this dependency.
 * MUST be conservative: return `true` whenever unsure.
 *
 * The rules, in order:
 *
 * 1. **Unfiltered → always `true`.** The body embeds every row of the collection, so a
 *    create/delete changes the row set and any update changes a row's content — and the
 *    default sort (`updatedAt`) moves the row. This is deliberate; do not "optimise" it.
 * 2. **`!precise` → always `true`.** An operator/nesting we do not model (`$or`, `$ne`,
 *    `$gt`, malformed JSON) means membership cannot be computed.
 * 3. **create** → `rowMatchesEquality(equality, rowAfter)`. A body whose filter cannot
 *    match the new row cannot gain it; when it does match, the body's content *and* order
 *    changed. A missing `rowAfter` is unknown → `true`.
 * 4. **delete** → `rowMatchesEquality(equality, rowBefore)` (same reasoning, same
 *    missing-row fallback).
 * 5. **update** → affected when ANY of:
 *    - a field used by the filter changed (`filterFields ∩ changedFields`), because the
 *      row may enter or leave the result set;
 *    - a sort field changed, because the row's position in the body changes;
 *    - `projectedFields === null` (all fields selected) or a projected field changed,
 *      because the serialized body is stale;
 *    otherwise `false`.
 *
 * Field comparison is dotted-path aware: `meta` and `meta.status` conflict in either
 * direction, because patching `meta` rewrites `meta.status` and reading `meta` sees it.
 */
export function bodyAffectedByWrite(dependency: ListBodyDependency, change: WriteChange): boolean {
  // Rule 1: unfiltered bodies embed every row.
  if (dependency.unfiltered) return true;

  // Rule 2: unreasoned dependency → evict.
  if (!dependency.precise || dependency.equality === null) return true;

  switch (change.kind) {
    case "create":
      // Rule 3: membership of the new row decides both content and ordering.
      if (!change.rowAfter) return true;
      return rowMatchesEquality(dependency.equality, change.rowAfter);

    case "delete":
      // Rule 4: the body loses the row iff the filter could have matched it.
      if (!change.rowBefore) return true;
      return rowMatchesEquality(dependency.equality, change.rowBefore);

    case "update": {
      // Rule 5a: filter membership may change.
      if (intersects(dependency.filterFields, change.changedFields)) return true;
      // Rule 5b: the row's position in the body may change.
      if (intersects(dependency.sortFields, change.changedFields)) return true;
      // Rule 5c: the serialized row is stale.
      if (dependency.projectedFields === null) return true;
      if (intersects(dependency.projectedFields, change.changedFields)) return true;
      return false;
    }

    default:
      // Exhaustive for `WriteKind`; a value from an untyped caller stays safe.
      return true;
  }
}
