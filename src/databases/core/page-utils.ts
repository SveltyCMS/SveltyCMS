/**
 * @file src/databases/core/page-utils.ts
 * @description
 * Shared pure helpers for findPage (limit+1 hasMore), keyset cursors, and count modes.
 * Used by SQL and Mongo adapters so product semantics stay engine-agnostic.
 *
 * ### Features:
 * - empty-filter detection (zero Object.keys allocation path)
 * - estimate eligibility for count(mode)
 * - opaque keyset cursor encode/decode (id + optional sort field)
 * - merge keyset into Mongo-style query filters (SQL mapQuery understands $lt/$gt/$or/$and)
 * - limit+1 → FindPageResult slicing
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
