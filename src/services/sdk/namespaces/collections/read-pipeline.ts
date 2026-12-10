/**
 * @file src/services/sdk/namespaces/collections/read-pipeline.ts
 * @description
 * Read-path helpers for the collections namespace: filter normalization,
 * tenant/publication query building, find cache keys, and L1→L2 cache
 * read-through.
 *
 * ### Features:
 * - tenantId injection + publication clamping in one query build
 * - publication-aware cache keys (clamped callers never see cached "all" docs)
 * - sync FNV-1a query hashing (no WASM/async tax on list queries)
 * - pre-compiled projection tokens (bounded LRU) for cache-key interpolation
 * - request-cache → sync L2 → async L2 read-through with payload wrapping
 * - decryptReadResult: AES-256-GCM field decryption after DB/cache fetch
 * - assertEncryptedFieldsNotQueried: reject filter/sort on encrypted fields
 */

import { isEmptyQueryFilter, type PageCursorPayload } from "@src/databases/core/page-utils";
import {
  applyPublicationToQuery,
  publicationCacheSuffix,
  resolvePublicationFilter,
  type ActorContext,
  type PublicationFilter,
} from "@utils/security/publication-policy";
import { cacheService } from "@src/databases/cache/cache-service";
import type { BaseEntity, DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { getRequestCache, setRequestCache } from "./request-cache";
import { serializeQueryShape } from "@utils/fast-json";
import { FastLRU } from "@utils/native-utils";
import { AppError } from "@utils/error-handling";
import {
  decryptDocumentFields,
  decryptDocumentFieldsSync,
  hasHybridEnvelopeInDoc,
  hasHybridEnvelopeInResult,
  type FieldEncryptionContext,
} from "@utils/security/field-encryption";
import type { SchemaHotFlags } from "./schema-store";
import { logger } from "@utils/logger";
import type { FieldInstance, Schema, CollectionEntry } from "@src/content/types";
import { isAdmin } from "@src/databases/auth/constants";
import { redactReadEnvelope } from "@utils/field-access";
import { stripUnownedRows } from "./access-filter";
import {
  getReadConstraint,
  rowMatchesConstraint,
} from "@src/services/security/access-rule-service";
import type { LocalApiOptions } from "../types";
import { collectionTableName } from "@src/databases/core/collection-name";
import { getHotCollections } from "@src/services/intelligence/behavioral-learner";

/** Logical combinators — their array values are branches, never relation arrays. */
const LOGICAL_FILTER_KEYS = new Set(["$and", "$or", "$not", "AND", "OR", "NOT"]);

/**
 * Normalize relationship-style filters into Mongo-ish operators.
 * `{ rel: ["a","b"] }` → `{ rel: { $in: ["a","b"] } }`,
 * `{ rel: { $eq: [...] } }` → `$in`, `{ rel: { $ne: [...] } }` → `$nin`.
 *
 * Logical operators (`$and` / `$or` / `$not` and their uppercase spellings) keep
 * their structure: the operator value is never treated as a relation array, and
 * branches are normalized recursively so nested relation arrays still rewrite.
 *
 * Uses zero-allocation object traversal with lazy cloning only when an operator is rewritten.
 */
export function normalizeRelationshipFilter(filter: any): any {
  if (Array.isArray(filter) || isEmptyQueryFilter(filter)) return filter;
  let normalized: Record<string, any> | null = null;

  for (const key in filter) {
    if (!Object.hasOwn(filter, key)) continue;
    const value = filter[key];
    if (LOGICAL_FILTER_KEYS.has(key)) {
      if (Array.isArray(value)) {
        let list: any[] | null = null;
        for (let i = 0; i < value.length; i++) {
          const entry = value[i];
          const next = normalizeRelationshipFilter(entry);
          if (next !== entry) {
            if (!list) list = value.slice(0, i);
            list.push(next);
          } else if (list) {
            list.push(entry);
          }
        }
        if (list) {
          if (!normalized) normalized = { ...filter };
          normalized![key] = list;
        }
      } else if (value && typeof value === "object") {
        const next = normalizeRelationshipFilter(value);
        if (next !== value) {
          if (!normalized) normalized = { ...filter };
          normalized![key] = next;
        }
      }
      continue;
    }
    if (Array.isArray(value)) {
      if (!normalized) normalized = { ...filter };
      normalized![key] = { $in: value };
    } else if (value && typeof value === "object") {
      if ("$eq" in value && Array.isArray((value as any).$eq)) {
        if (!normalized) normalized = { ...filter };
        normalized![key] = { $in: (value as any).$eq };
      } else if ("$ne" in value && Array.isArray((value as any).$ne)) {
        if (!normalized) normalized = { ...filter };
        normalized![key] = { $nin: (value as any).$ne };
      }
    }
  }
  return normalized ?? filter;
}

/**
 * Build a tenant-scoped query with publication clamping applied.
 * Every DB query must keep tenantId injection exactly as today, and cached
 * "all" documents must never reach clamped callers — the returned
 * `effectiveFilter` feeds the publication-aware cache-key suffix.
 */
export function buildTenantQuery(
  filter: any,
  tenantId: DatabaseId | null | undefined,
  actor: ActorContext,
  requestedPublicationFilter: PublicationFilter | string | null | undefined,
): { query: any; effectiveFilter: PublicationFilter } {
  const effectiveFilter = resolvePublicationFilter(actor, requestedPublicationFilter ?? null);
  let query: any;
  if (tenantId) {
    query = { ...filter, tenantId: tenantId as DatabaseId };
    applyPublicationToQuery(query, effectiveFilter);
  } else if (effectiveFilter === "all") {
    // Zero-allocation fast path: unconstrained queries skip shallow clone entirely
    query = filter;
  } else {
    query = { ...filter };
    applyPublicationToQuery(query, effectiveFilter);
  }
  return { query, effectiveFilter };
}

/**
 * Sync FNV-1a hash for query cache keys — avoids async hash-wasm on every list find.
 */
export function syncQueryHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export interface BuildFindCacheKeyParams {
  schemaId: string;
  tenantId: DatabaseId | null | undefined;
  /** Raw caller filter — used by the status-only branch (not the merged query). */
  filter: any;
  /** Merged query (cursor + tenant + publication already applied). */
  query: any;
  limit: number;
  offset: number;
  sort: any;
  decodedCursor: PageCursorPayload | null;
  effectiveFilter: PublicationFilter;
  skipRequestCache: boolean;
  bypassCache: boolean;
  options: {
    fields?: unknown;
    populate?: unknown;
    sortField?: string;
    sortDirection?: string;
    language?: string;
    search?: string;
    editEntryId?: string;
    [key: string]: unknown;
  };
}

function hasExtraQueryKeys(query: Record<string, unknown>): boolean {
  for (const k in query) {
    if (Object.hasOwn(query, k) && k !== "tenantId" && k !== "status") {
      return true;
    }
  }
  return false;
}

function isSingleKeyObject(obj: Record<string, unknown>, targetKey: string): boolean {
  let count = 0;
  for (const k in obj) {
    if (Object.hasOwn(obj, k)) {
      count++;
      if (count > 1 || k !== targetKey) return false;
    }
  }
  return count === 1;
}

/** Max entries in the projection-token LRU cache (bounded — never unbounded). */
const PROJECTION_TOKEN_CACHE_MAX = 500;

/**
 * Bounded LRU cache: canonical field encoding → pre-serialized projection
 * token. Repeated find() calls with identical fields/populate arrays skip the
 * per-call JSON.stringify re-walk that serializeQueryShape would otherwise do
 * on every hash.
 */
const projectionTokenCache = new FastLRU<string, string>({ max: PROJECTION_TOKEN_CACHE_MAX });

/**
 * Collision-free single-pass key for a string array.
 *
 * A bare comma join would make `["a","b"]` and `["a,b"]` share the key
 * `"a,b"` — two distinct projections would then serve each other's cached
 * responses. Length-prefixing every element makes the encoding injective:
 * `["a","b"]` → `"1:a,1:b"`, `["a,b"]` → `"3:a,b"`.
 */
function encodeFieldKey(fields: readonly string[]): string {
  if (fields.length === 0) return "";
  let out = `${fields[0].length}:${fields[0]}`;
  for (let i = 1; i < fields.length; i++) {
    out += `,${fields[i].length}:${fields[i]}`;
  }
  return out;
}

/**
 * Pre-serialized serializeQueryShape-compatible projection component.
 *
 * Mirrors the exact serialization serializeQueryShape produces for its
 * fields/populate arguments (`JSON.stringify` for arrays/objects, `String()`
 * for other truthy values, `""` for falsy), so the FNV branch can feed the
 * cached token straight back into serializeQueryShape without changing the
 * hash input. String[] inputs are keyed by their length-prefixed encoding — a
 * single cheap pass instead of a JSON.stringify re-walk on every call.
 */
function serializeShapeComponent(fields: unknown): string {
  if (!fields) return "";
  if (Array.isArray(fields)) {
    if (fields.length === 0) return "[]"; // constant — matches JSON.stringify([])
    const key = encodeFieldKey(fields);
    const cached = projectionTokenCache.get(key);
    if (cached !== undefined) return cached;
    const serialized = JSON.stringify(fields);
    projectionTokenCache.set(key, serialized);
    return serialized;
  }
  if (typeof fields === "object") {
    // Nested/object shapes: serializeQueryShape-compatible short form.
    const serialized = JSON.stringify(fields);
    projectionTokenCache.set(`o:${serialized}`, serialized);
    return serialized;
  }
  return String(fields);
}

/**
 * Canonical projection token for cache-key interpolation (status-only branch).
 *
 * undefined/null/empty → `""`, string[] → the collision-free length-prefixed
 * encoding (the same key the shape cache is keyed by), nested/object shapes →
 * the serializeQueryShape-compatible short form cached on the canonical key.
 */
function canonicalFieldToken(fields: unknown): string {
  if (fields === undefined || fields === null || fields === "") return "";
  if (Array.isArray(fields)) {
    return fields.length === 0 ? "" : encodeFieldKey(fields);
  }
  if (typeof fields === "object") return serializeShapeComponent(fields);
  return String(fields);
}

/**
 * Reproduce find()'s four-branch cache key logic exactly:
 * default_50 → :find:id: → status-only → FNV hash of the full query shape.
 * Returns null when both request cache and L2 are bypassed.
 */
export function buildFindCacheKey(params: BuildFindCacheKeyParams): string | null {
  const {
    schemaId,
    tenantId,
    filter,
    query,
    limit,
    offset,
    sort,
    decodedCursor,
    effectiveFilter,
    skipRequestCache,
    bypassCache,
    options,
  } = params;

  if (skipRequestCache && bypassCache) return null;

  const tenantPrefix = tenantId ? `${tenantId}:` : "global:";
  const langSuffix = options.language ? `:lang:${options.language}` : "";
  const isDefaultList =
    !options.fields &&
    !options.populate &&
    !options.language &&
    !options.search &&
    !options.editEntryId &&
    limit === 50 &&
    offset === 0 &&
    !sort &&
    !decodedCursor &&
    isEmptyQueryFilter(filter) &&
    !hasExtraQueryKeys(query);

  if (isDefaultList) {
    return `${tenantPrefix}collection:${schemaId}:find:default_50${publicationCacheSuffix(effectiveFilter)}`;
  }
  if (
    query._id &&
    isSingleKeyObject(query, "_id") &&
    limit === 50 &&
    offset === 0 &&
    !sort &&
    !options.language &&
    !options.search
  ) {
    return `${tenantPrefix}collection:${schemaId}:find:id:${query._id}`;
  }
  const isMultiColumnSort = Array.isArray(sort) && sort.length > 1;
  if (
    !decodedCursor &&
    !isMultiColumnSort &&
    isEmptyQueryFilter(filter) &&
    !options.search &&
    !options.editEntryId
  ) {
    // Status-only list (no extra filter) — skip JSON.stringify. Fields/populate
    // interpolate via the canonical token (comma join for arrays) so repeated
    // finds with identical projections reuse the same string.
    let sortField = options.sortField ?? "";
    let sortDirection = options.sortDirection ?? "desc";
    if (!options.sortField && sort) {
      if (Array.isArray(sort)) {
        const first = sort[0];
        if (Array.isArray(first)) {
          sortField = first[0] ?? "";
          sortDirection = first[1] ?? "desc";
        }
      } else if (typeof sort === "object") {
        for (const k in sort) {
          if (Object.hasOwn(sort, k)) {
            sortField = k;
            sortDirection = (sort as Record<string, string>)[k] ?? "desc";
            break;
          }
        }
      }
    }
    return `${tenantPrefix}collection:${schemaId}:find:${effectiveFilter}:${limit}:${offset}:${sortField}:${sortDirection}:${canonicalFieldToken(options.fields)}:${canonicalFieldToken(options.populate)}${langSuffix}`;
  }
  // Sync FNV with flat delimited query shape — avoids JSON.stringify
  // reflection tax on list queries. fields/populate shape the RESPONSE,
  // so they must be part of the key (pre-serialized via the token cache).
  const searchPart = options.search ? `|search:${options.search}` : "";
  const editPart = options.editEntryId ? `|edit:${options.editEntryId}` : "";
  const queryHash = syncQueryHash(
    serializeQueryShape(
      query,
      limit,
      offset,
      sort,
      serializeShapeComponent(options.fields),
      serializeShapeComponent(options.populate),
    ) +
      langSuffix +
      searchPart +
      editPart,
  );
  return `${tenantPrefix}collection:${schemaId}:find:${queryHash}`;
}

/** Fresh window: 60s — list data changes often during editorial work. */
export const COLLECTION_QUERY_TTL_MS = 60_000;
/** Stale window: 5 min — serve stale while revalidating (SWR). */
export const COLLECTION_QUERY_STALE_MS = 300_000;
/**
 * Hot window: lists of behaviorally-hot collections keep the same fresh TTL but
 * are served stale much longer (SWR) — background revalidation absorbs editorial
 * writes without blocking frequent readers. Cold collections keep the default.
 */
export const COLLECTION_QUERY_HOT_STALE_MS = 15 * 60_000;
const HOT_COLLECTIONS_LIMIT = 20;
const HOT_COLLECTIONS_MEMO_MS = 10_000;
const _hotCollectionMemo = new Map<string, { at: number; ids: ReadonlySet<string> }>();

/**
 * Heat-aware SWR: true when this list key belongs to a currently-hot collection.
 */
export function isHotCollectionId(collectionId: string, tenantId?: string | null): boolean {
  const tid = tenantId || "global";
  const now = Date.now();
  let memo = _hotCollectionMemo.get(tid);
  if (!memo || now - memo.at > HOT_COLLECTIONS_MEMO_MS) {
    const ids = new Set(getHotCollections(tid, HOT_COLLECTIONS_LIMIT).map((c) => c.id));
    memo = { at: now, ids };
    _hotCollectionMemo.set(tid, memo);
  }
  return memo.ids.has(collectionId);
}

/**
 * One findByIds per related collection so list cells do not HTTP-fetch each row.
 * Replaces stored ids with `{ _id, [displayField] }` for Relation Display.
 */
export async function hydrateRelationDisplays(
  entries: CollectionEntry[] | unknown[],
  collection: Schema,
  dbAdapter: IDBAdapter,
  tenantId?: string | null,
): Promise<void> {
  if (!entries || entries.length === 0 || !Array.isArray(collection.fields)) return;

  type RelField = { name: string; table: string; displayField: string };
  const relFields: RelField[] = [];
  for (const field of collection.fields as Array<Record<string, unknown>>) {
    const widgetName = (field.widget as { Name?: string } | undefined)?.Name;
    if (widgetName !== "Relation" && widgetName !== "RelationList") continue;
    const target = typeof field.collection === "string" ? field.collection : "";
    const displayField = typeof field.displayField === "string" ? field.displayField : "";
    const name = String(field.db_fieldName || field.name || field.label || "");
    if (!target || !displayField || !name) continue;
    relFields.push({ name, table: collectionTableName(target), displayField });
  }
  if (relFields.length === 0) return;

  const byTable = new Map<string, { displayField: string; names: string[]; ids: Set<string> }>();
  for (const rel of relFields) {
    let group = byTable.get(rel.table);
    if (!group) {
      group = { displayField: rel.displayField, names: [], ids: new Set() };
      byTable.set(rel.table, group);
    }
    group.names.push(rel.name);
    for (const entry of entries as Array<Record<string, unknown>>) {
      const raw = entry[rel.name];
      const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
      for (const v of values) {
        if (typeof v === "string" && v) group.ids.add(v);
      }
    }
  }

  const lookups = await Promise.all(
    [...byTable.entries()].map(async ([table, group]) => {
      const ids = [...group.ids];
      if (ids.length === 0) return { group, rows: [] as Record<string, unknown>[] };
      try {
        const res = await dbAdapter.crud.findByIds<BaseEntity & Record<string, unknown>>(
          table,
          ids as DatabaseId[],
          {
            tenantId: tenantId as DatabaseId,
            fields: ["_id", group.displayField],
            limit: ids.length,
          },
        );
        const rows = res.success && Array.isArray(res.data) ? res.data : [];
        return { group, rows };
      } catch (err) {
        logger.debug("[read-pipeline] Relation hydrate skipped", { table, err });
        return { group, rows: [] as Record<string, unknown>[] };
      }
    }),
  );

  for (const { group, rows } of lookups) {
    if (rows.length === 0) continue;
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const id = String(row._id ?? "");
      if (id) byId.set(id, row as Record<string, unknown>);
    }
    for (const entry of entries as Array<Record<string, unknown>>) {
      for (const name of group.names) {
        const raw = entry[name];
        if (Array.isArray(raw)) {
          entry[name] = raw.map((v) =>
            typeof v === "string" && byId.has(v)
              ? { _id: v, [group.displayField]: byId.get(v)?.[group.displayField] }
              : v,
          );
        } else if (typeof raw === "string" && byId.has(raw)) {
          entry[name] = {
            _id: raw,
            [group.displayField]: byId.get(raw)?.[group.displayField],
          };
        }
      }
    }
  }
}

/** Wrap a raw cache payload into the canonical `{ success, data }` envelope. */
function normalizeCachePayload(raw: any): any {
  return raw && typeof raw === "object" && "success" in raw ? raw : { success: true, data: raw };
}

/**
 * Read-through with the same null checks and payload wrapping as the legacy
 * inline logic: request cache first, then cacheService.getSync, then
 * cacheService.get. Callers re-register the key with their collectionId
 * after a hit so list keys keep joining the keyspace index.
 */
export async function readThroughCache(
  cacheKey: string,
  tenantId: DatabaseId | null | undefined,
  opts: { skipRequestCache: boolean; bypassCache: boolean },
): Promise<{ hit: boolean; payload?: any }> {
  // Single L1 lookup — was hasRequestCache + getRequestCache, i.e. two LRU
  // reads and two recency promotions per hit. Values stored in the request
  // cache are always envelope objects, so `undefined` means "absent".
  if (!opts.skipRequestCache) {
    const payload = getRequestCache(cacheKey);
    if (payload !== undefined) return { hit: true, payload };
  }

  if (!opts.bypassCache) {
    const cacheTenant = (tenantId || undefined) as string;
    const syncCached = cacheService.getSync?.<any>(cacheKey, cacheTenant);
    if (syncCached !== undefined && syncCached !== null) {
      const payload = normalizeCachePayload(syncCached);
      setRequestCache(cacheKey, payload);
      return { hit: true, payload };
    }
    try {
      const cached = await cacheService.get<any>(cacheKey, cacheTenant);
      if (cached !== undefined && cached !== null) {
        const payload = normalizeCachePayload(cached);
        setRequestCache(cacheKey, payload);
        return { hit: true, payload };
      }
    } catch (error) {
      logger.debug("[read-pipeline] suppressed error", error);
    }
  }

  return { hit: false };
}

function shallowCloneDoc(doc: unknown): unknown {
  if (!doc || typeof doc !== "object") return doc;
  return { ...(doc as Record<string, unknown>) };
}

function decryptOneDoc(
  doc: unknown,
  fieldNames: readonly string[],
  context: FieldEncryptionContext,
): void {
  if (!doc || typeof doc !== "object") return;
  decryptDocumentFieldsSync(doc as Record<string, unknown>, fieldNames, context);
}

async function decryptOneDocAsync(
  doc: unknown,
  fieldNames: readonly string[],
  context: FieldEncryptionContext,
): Promise<void> {
  if (!doc || typeof doc !== "object") return;
  await decryptDocumentFields(doc as Record<string, unknown>, fieldNames, context);
}

async function decryptReadResultAsync(
  result: unknown,
  fieldNames: readonly string[],
  context: FieldEncryptionContext,
  clone: boolean,
): Promise<unknown> {
  if (result && typeof result === "object" && "success" in result && "data" in result) {
    const envelope = result as { data: unknown };
    if (envelope.data == null) return result;
    if (Array.isArray(envelope.data)) {
      const data = clone ? envelope.data.map(shallowCloneDoc) : envelope.data;
      for (let i = 0; i < data.length; i++) {
        await decryptOneDocAsync(data[i], fieldNames, context);
      }
      return clone ? { ...envelope, data } : result;
    }
    const doc = clone ? shallowCloneDoc(envelope.data) : envelope.data;
    await decryptOneDocAsync(doc, fieldNames, context);
    return clone ? { ...envelope, data: doc } : result;
  }

  if (Array.isArray(result)) {
    const out = clone ? result.map(shallowCloneDoc) : result;
    for (let i = 0; i < out.length; i++) {
      await decryptOneDocAsync(out[i], fieldNames, context);
    }
    return out;
  }
  const doc = clone ? shallowCloneDoc(result) : result;
  await decryptOneDocAsync(doc, fieldNames, context);
  return doc;
}

/**
 * Decrypt `encrypt: true` fields on an SDK `{ success, data }` envelope (or a
 * bare document / array). When `clone` is true (default), the source is not
 * mutated — required so L1/L2 caches keep ciphertext.
 *
 * Stays synchronous (zero Promise/microtask overhead) for standard AES-256-GCM
 * fields, and transparently switches to async WebCrypto decryption when any
 * field holds a hybrid ML-KEM (`v1:`/`v2:`) envelope.
 */
export function decryptReadResult(
  result: any,
  hot: SchemaHotFlags,
  context: FieldEncryptionContext,
  opts?: { clone?: boolean },
): any {
  if (!hot._hasEncryptedFields || !hot._encryptedFieldNames?.length) return result;
  if (!result) return result;

  const fieldNames = hot._encryptedFieldNames;
  const clone = opts?.clone !== false;

  if (hasHybridEnvelopeInResult(result, fieldNames)) {
    return decryptReadResultAsync(result, fieldNames, context, clone);
  }

  // Fast sync path: no hybrid envelopes present, so no per-document promise/microtask
  // is created on the hot read lane.
  if (typeof result === "object" && "success" in result && "data" in result) {
    if (result.data == null) return result;
    if (Array.isArray(result.data)) {
      const data = clone ? result.data.map(shallowCloneDoc) : result.data;
      for (let i = 0; i < data.length; i++) {
        decryptOneDoc(data[i], fieldNames, context);
      }
      return clone ? { ...result, data } : result;
    }
    const doc = clone ? shallowCloneDoc(result.data) : result.data;
    decryptOneDoc(doc, fieldNames, context);
    return clone ? { ...result, data: doc } : result;
  }

  if (Array.isArray(result)) {
    const out = clone ? result.map(shallowCloneDoc) : result;
    for (let i = 0; i < out.length; i++) {
      decryptOneDoc(out[i], fieldNames, context);
    }
    return out;
  }
  const doc = clone ? shallowCloneDoc(result) : result;
  decryptOneDoc(doc, fieldNames, context);
  return doc;
}

/**
 * Memoized per-schema encrypted-field sets.
 *
 * Schema objects are memoized singletons (schema-store cache), so the Set is
 * built once per schema instead of on every find()/count()/findStreaming()
 * call. A WeakMap keeps the sets off the schema object itself — schemas get
 * structuredClone'd into SvelteKit load data, and a Set property would
 * serialize as `{}` in schema API responses.
 */
const encryptedFieldSets = new WeakMap<object, ReadonlySet<string>>();

function getEncryptedFieldSet(hot: SchemaHotFlags): ReadonlySet<string> | null {
  const names = hot._encryptedFieldNames;
  if (!names || names.length === 0) return null;
  let set = encryptedFieldSets.get(hot as object);
  if (!set) {
    set = new Set(names);
    encryptedFieldSets.set(hot as object, set);
  }
  return set;
}

/**
 * Depth-first filter walk rejecting any key that is an encrypted field.
 * Hoisted to module scope so repeated find()/count() calls share one closure
 * instead of allocating a fresh `walk` per call.
 */
function assertNoEncryptedFilterKeys(node: unknown, names: ReadonlySet<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) assertNoEncryptedFilterKeys(node[i], names);
    return;
  }
  const rec = node as Record<string, unknown>;
  for (const key in rec) {
    if (!Object.hasOwn(rec, key)) continue;
    if (key.startsWith("$")) {
      assertNoEncryptedFilterKeys(rec[key], names);
      continue;
    }
    if (names.has(key)) {
      throw new AppError(
        `Cannot filter on encrypted field "${key}".`,
        400,
        "ENCRYPTED_FIELD_NOT_QUERYABLE",
      );
    }
  }
}

/**
 * Encrypted fields cannot be filtered or sorted: AES-256-GCM IVs are random,
 * so equality on plaintext never matches stored ciphertext.
 */
export function assertEncryptedFieldsNotQueried(
  filter: any,
  hot: SchemaHotFlags,
  sortField?: string,
): void {
  const names = getEncryptedFieldSet(hot);
  if (!names) return;

  if (sortField && names.has(sortField)) {
    throw new AppError(
      `Cannot sort by encrypted field "${sortField}".`,
      400,
      "ENCRYPTED_FIELD_NOT_QUERYABLE",
    );
  }

  assertNoEncryptedFilterKeys(filter, names);
}

/**
 * Decrypt each document yielded by a collection stream (findStreaming).
 */
export async function* decryptReadStream(
  source: AsyncIterable<any>,
  hot: SchemaHotFlags,
  context: FieldEncryptionContext,
): AsyncIterable<any> {
  if (!hot._hasEncryptedFields || !hot._encryptedFieldNames?.length) {
    yield* source;
    return;
  }
  const fieldNames = hot._encryptedFieldNames;
  for await (const doc of source) {
    const clone = shallowCloneDoc(doc);
    if (hasHybridEnvelopeInDoc(clone, fieldNames)) {
      await decryptOneDocAsync(clone, fieldNames, context);
    } else {
      decryptOneDoc(clone, fieldNames, context);
    }
    yield clone;
  }
}

/** Shared placeholder — never read, because the context is only used when fields encrypt. */
export const NO_ENCRYPTION_CONTEXT: FieldEncryptionContext = Object.freeze({
  collectionId: "",
  tenantId: "",
});

/**
 * Shared `{ clone: true }` options object for `decryptReadResult` — the function
 * only reads `opts.clone` (never mutates opts), so the hot read lanes share one
 * frozen instance instead of allocating one per call.
 */
export const DECRYPT_CLONE_OPTIONS = Object.freeze({ clone: true });

/**
 * Field encryption context for tenant/collection scope.
 */
export function fieldEncryptionContext(
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
): FieldEncryptionContext {
  return {
    collectionId: String(schema._id ?? schema.name ?? ""),
    tenantId: tenantId != null && String(tenantId).length > 0 ? String(tenantId) : "global",
  };
}

/**
 * Encryption context for the read path.
 */
export function readEncryptionContext(
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  hot: { _hasEncryptedFields?: boolean },
): FieldEncryptionContext {
  return hot._hasEncryptedFields ? fieldEncryptionContext(schema, tenantId) : NO_ENCRYPTION_CONTEXT;
}

/** Admins and system callers keep every field. Everyone else is redacted. */
function readerMaySeeGuardedFields(
  user: { _id?: unknown; role?: unknown; isAdmin?: unknown } | null | undefined,
  system?: boolean,
): boolean {
  if (system) return true;
  if (!user) return false;
  return user._id === "system" || isAdmin(user);
}

function finalizePresentRead(
  decoded: unknown,
  schema: Schema,
  hot: SchemaHotFlags,
  encCtx: FieldEncryptionContext,
  user: LocalApiOptions["user"],
  system?: boolean,
): unknown {
  const mustRedactOmitted = Boolean(hot._hasOmittedFields && !system && user?._id !== "system");
  const permitted =
    (!hot._hasGuardedFields || readerMaySeeGuardedFields(user, system)) && !mustRedactOmitted
      ? decoded
      : redactReadEnvelope(decoded, schema.fields as FieldInstance[], user);
  if (system || isAdmin(user)) return permitted;

  let scoped = permitted;
  const ownership = (schema as { ownership?: { field?: unknown } }).ownership;
  const ownerField = ownership && typeof ownership === "object" ? ownership.field : undefined;
  if (typeof ownerField === "string" && ownerField) {
    scoped = stripUnownedRows(scoped, ownerField, user);
  }

  const constraint = getReadConstraint(String(schema._id || schema.name || ""), {
    user: user as { _id?: unknown; role?: unknown } | null | undefined,
    tenantId: encCtx.tenantId || null,
  });
  if (constraint && scoped && typeof scoped === "object") {
    const record = scoped as { data?: unknown };
    if (Array.isArray(record.data)) {
      const filtered = record.data.filter((row) => rowMatchesConstraint(row, constraint));
      if (filtered.length !== record.data.length) {
        scoped = { ...record, data: filtered };
      }
    } else if (record.data && !rowMatchesConstraint(record.data, constraint)) {
      scoped = { ...record, data: null };
    }
  }
  return scoped;
}

/**
 * Decrypt, then drop fields the caller may not read. The cache keeps the full
 * row; this runs on the way out. Unguarded schemas and admins return the
 * decrypt result unchanged. Stays synchronous unless hybrid ML-KEM fields
 * require async WebCrypto decryption.
 */
export function presentRead(
  result: unknown,
  schema: Schema,
  hot: SchemaHotFlags,
  encCtx: FieldEncryptionContext,
  user: LocalApiOptions["user"],
  system?: boolean,
): any {
  const decoded = decryptReadResult(result, hot, encCtx, DECRYPT_CLONE_OPTIONS);
  if (decoded instanceof Promise) {
    return decoded.then((resolved) =>
      finalizePresentRead(resolved, schema, hot, encCtx, user, system),
    );
  }
  return finalizePresentRead(decoded, schema, hot, encCtx, user, system);
}
