/**
 * @file src/services/security/field-permission-service.ts
 * @description
 * Field-level read permissions — cached, DB-driven via system settings.
 *
 * Adds a field-granularity layer on top of endpoint-level RBAC: a role may be
 * allowed to call `/api/collections/posts` (endpoint permission) but only read
 * `title`/`body` — never `internal_notes` or `revenue`.
 *
 * ### Configuration (private setting `FIELD_PERMISSIONS`, JSON object)
 * ```json
 * {
 *   "posts": {
 *     "editor": ["title", "body", "slug"],
 *     "writer": ["title"]
 *   }
 * }
 * ```
 * Meaning: for collection `posts`, role `editor` may READ only the listed
 * fields; `writer` only `title`. Admins and roles without an entry keep full
 * access. An absent / empty config disables filtering entirely (zero cost).
 *
 * ### Features:
 * - module-level memo with TTL (60s) + explicit invalidation on settings change
 * - sync fast-path (`getPrivateSettingSync`) — no async hop on the hot path
 * - admin fast-path — admins always see every field
 * - recursive stripping of nested objects inside list/entry payloads
 * - `explainCollectionAccess` — pure read/write matrix + per-field reason, derived
 *   from the same `canAccessField` predicate the enforcement paths use
 * - best-effort: config parse failure degrades to "no filtering"
 */

import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { logger } from "@utils/logger";
import { enforceFieldAccess, canAccessField } from "@utils/field-access";
import { fieldDeclaresGuard, fieldDeclaresGuardDeep, childFieldsOf } from "@utils/field-guard";
import { isAdmin } from "@src/databases/auth/constants";
import { lazyModule } from "@utils/lazy-module";
import type { DatabaseId, FieldInstance } from "@src/content/types";
import type { User } from "@src/databases/auth/types";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

/** Cached lazy handle to the content registry — one module-registry lookup instead of one per miss. */
const loadContentRegistryModule = /* @__PURE__ */ lazyModule(
  () => import("@src/stores/content-registry.svelte"),
);

/** Shape of the FIELD_PERMISSIONS setting. */
export type FieldPermissionConfig = Record<string, Record<string, string[]>>;

const CONFIG_TTL_MS = 60_000;
let cachedConfig: FieldPermissionConfig | null = null;
let cachedAt = 0;
let hasConfig = false;
const cachedAllowedSets = new Map<string, Set<string> | null>();

/**
 * Returns the parsed field-permission config (memoized, 60s TTL).
 * Returns `null` when the feature is disabled or unparseable.
 */
export function getFieldPermissionConfig(): FieldPermissionConfig | null {
  const now = Date.now();
  if (cachedConfig !== null && now - cachedAt < CONFIG_TTL_MS) return cachedConfig;
  if (cachedConfig === null && hasConfig && now - cachedAt < CONFIG_TTL_MS) return null;

  let parsed: FieldPermissionConfig | null = null;
  try {
    const raw = getPrivateSettingSync("FIELD_PERMISSIONS") as unknown;
    if (raw && typeof raw === "object") {
      parsed = raw as FieldPermissionConfig;
    } else if (typeof raw === "string" && raw.trim()) {
      const maybe = JSON.parse(raw);
      if (maybe && typeof maybe === "object") parsed = maybe as FieldPermissionConfig;
    }
  } catch (err) {
    logger.warn("[FieldPermissions] Invalid FIELD_PERMISSIONS config:", err);
    parsed = null;
  }

  hasConfig = parsed !== null && Object.keys(parsed).length > 0;
  cachedConfig = parsed;
  cachedAt = now;
  cachedAllowedSets.clear();
  return hasConfig ? parsed : null;
}

/** Drop the memo so the next request re-reads the setting (settings save). */
export function invalidateFieldPermissionCache(): void {
  cachedConfig = null;
  hasConfig = false;
  cachedAt = 0;
  cachedAllowedSets.clear();
}

/**
 * Returns the pre-compiled allowed field Set for a (collection, role) pair.
 * Returns `null` when there is no restrictive policy for this role (full access).
 */
export function getAllowedFieldSet(
  collection: string,
  role: string | undefined,
): Set<string> | null {
  if (!role || !collection) return null;
  const config = getFieldPermissionConfig();
  if (!config) return null;

  const key = `${collection}:${role}`;
  if (cachedAllowedSets.has(key)) {
    return cachedAllowedSets.get(key) ?? null;
  }

  const allowed = config[collection]?.[role];
  if (!allowed || allowed.length === 0) {
    cachedAllowedSets.set(key, null);
    return null;
  }

  const set = new Set<string>(allowed);
  set.add("_id"); // `_id` is the record identity — never strip it.
  cachedAllowedSets.set(key, set);
  return set;
}

/**
 * Strips fields the role may not read from a single entry object.
 * Mutates a shallow copy — the input object is left untouched.
 * Roles without an explicit policy keep full access.
 */
export function filterEntryFields<T extends Record<string, unknown>>(
  entry: T,
  collection: string,
  role: string | undefined,
  isAdmin = false,
  precomputedAllowedSet?: Set<string> | null,
): T {
  if (isAdmin || !entry || typeof entry !== "object") return entry;
  if (!role) return entry;

  const allowedSet =
    precomputedAllowedSet !== undefined
      ? precomputedAllowedSet
      : getAllowedFieldSet(collection, role);

  if (!allowedSet) return entry; // no policy → full access

  const result: Record<string, unknown> = {};
  for (const key in entry) {
    if (Object.hasOwn(entry, key) && allowedSet.has(key)) {
      result[key] = entry[key];
    }
  }
  return result as T;
}

/**
 * Applies field-level filtering to an API response body. Handles the common
 * shapes produced by collection handlers: `{ data: T[] }`, `{ data: T }`,
 * a bare array, or a bare object. Unknown shapes pass through untouched.
 */
export function applyFieldPermissionsToBody(
  body: unknown,
  collection: string | null,
  role: string | undefined,
  isAdmin = false,
): unknown {
  if (isAdmin || !collection || !body || !role) return body;

  // Pre-resolve the allowed Set once per response (avoid per-item resolution)
  const allowedSet = getAllowedFieldSet(collection, role);
  if (!allowedSet) return body;

  const filterEntry = <T extends Record<string, unknown>>(item: T): T =>
    filterEntryFields(item, collection, role, isAdmin, allowedSet);

  if (Array.isArray(body)) {
    const arr = body as unknown[];
    const res: unknown[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      res.push(
        item && typeof item === "object" && !Array.isArray(item)
          ? filterEntry(item as Record<string, unknown>)
          : item,
      );
    }
    return res;
  }

  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      const arr = record.data as unknown[];
      const filteredData: unknown[] = [];
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        filteredData.push(
          item && typeof item === "object" && !Array.isArray(item)
            ? filterEntry(item as Record<string, unknown>)
            : item,
        );
      }
      return {
        ...record,
        data: filteredData,
      };
    }
    if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) {
      return {
        ...record,
        data: filterEntry(record.data as Record<string, unknown>),
      };
    }
    // Bare object (e.g. a single entry or a stats payload) — filter it.
    return filterEntry(record);
  }

  return body;
}

/**
 * Extracts the collection name from an API path, or `null` when the path is
 * not a collection-data route. Handles `/api/collections/{name}...` and
 * `/api/content/{name}...` plus the LocalSDK `/api/local/...` prefix.
 */
export function getCollectionFromPath(pathname: string): string | null {
  if (!pathname || !pathname.startsWith("/api/")) return null;
  // Zero-allocation segment scan (no split/filter): walk the API path in place
  // and return the collection segment as soon as its position is known.
  const end = pathname.length;
  let pos = 5; // after "/api/"
  let first: string | null = null;
  for (let index = 1; index <= 3; index++) {
    while (pos < end && pathname.charCodeAt(pos) === 47 /* "/" */) pos++;
    if (pos >= end) return null;
    const slash = pathname.indexOf("/", pos);
    const segEnd = slash < 0 ? end : slash;
    const segment = pathname.slice(pos, segEnd);

    if (index === 1) {
      first = segment;
    } else if (index === 2) {
      // /api/collections/{name} and /api/content/{name}
      if (first === "collections" || first === "content") return segment;
    } else if (first === "local") {
      // /api/local/{namespace}/{collection} keeps the legacy parts[3] shape.
      return segment;
    }

    pos = segEnd;
  }
  return null;
}

const guardedFieldsWeakMap = new WeakMap<FieldInstance[], boolean>();

// ─── Permission explain (dry-run) ─────────────────────────────────────────────

/**
 * Why a field decision came out the way it did. Descriptive only — enforcement
 * always uses `canAccessField`, so a stale label can never grant access.
 */
export type FieldAccessReason =
  | "admin"
  | "no_policy"
  | "role_granted"
  | "visibility_granted"
  | "hidden"
  | "visibility_denied"
  | "role_list_empty"
  | "role_not_granted"
  | "auth_required"
  | "parent_denied";

export interface FieldAccessDecision {
  /** Dotted field path (`seo.title` for nested group fields). */
  path: string;
  /** Effective read access — false when the field or an ancestor is denied. */
  read: boolean;
  /** Effective write access — false when the field or an ancestor is denied. */
  write: boolean;
  /** True when the schema declares a restriction (even when this actor is allowed). */
  guarded: boolean;
  readReason: FieldAccessReason;
  writeReason: FieldAccessReason;
}

export interface CollectionAccessExplanation {
  role: string;
  fields: FieldAccessDecision[];
  /** Paths `redactRecord` will drop for this actor. */
  readDenied: string[];
  /** Paths the write guard will reject with 403 for this actor. */
  writeDenied: string[];
}

type AccessActor = User | { _id: string; role: string } | null | undefined;

/** Descriptive mirror of `canAccessField`'s branch order (never used to decide). */
function explainReason(
  field: FieldInstance,
  user: AccessActor,
  operation: "read" | "write",
  allowed: boolean,
): FieldAccessReason {
  const userId = user?._id || null;
  if (userId === "system" || isAdmin(user)) return "admin";

  const permissions = field.permissions;
  const extra = field as { hidden?: boolean; visibility?: string };
  const isHidden = Boolean(extra.hidden || extra.visibility === "hidden");

  if (!permissions) return allowed ? "no_policy" : "hidden";

  if (permissions.visibility === "private" || permissions.visibility === "hidden") {
    return allowed ? "visibility_granted" : "visibility_denied";
  }
  if (operation === "read" && isHidden) return "hidden";
  if (permissions.requiredAuth && !userId) return "auth_required";

  const roles = operation === "read" ? permissions.readRoles : permissions.writeRoles;
  if (Array.isArray(roles)) {
    if (roles.length === 0) return "role_list_empty";
    return allowed ? "role_granted" : "role_not_granted";
  }
  return allowed ? "no_policy" : "role_not_granted";
}

function collectDecisions(
  fields: readonly FieldInstance[],
  user: AccessActor,
  prefix: string,
  parentRead: boolean,
  parentWrite: boolean,
  out: FieldAccessDecision[],
): void {
  for (const field of fields) {
    const name = (field.db_fieldName || (field as { name?: string }).name) as string | undefined;
    if (!name) continue;
    const path = prefix ? `${prefix}.${name}` : name;

    const readSelf = canAccessField(field, user, "read");
    const writeSelf = canAccessField(field, user, "write");
    const read = parentRead && readSelf;
    const write = parentWrite && writeSelf;

    out.push({
      path,
      read,
      write,
      guarded: fieldDeclaresGuard(field),
      readReason: parentRead ? explainReason(field, user, "read", readSelf) : "parent_denied",
      writeReason: parentWrite ? explainReason(field, user, "write", writeSelf) : "parent_denied",
    });

    const children = childFieldsOf(field);
    if (children.length > 0) {
      collectDecisions(children, user, path, read, write, out);
    }
  }
}

/**
 * Flattens a schema into a per-field read/write matrix for the actor, including
 * nested group/repeater leaves as dotted paths. Pure and side-effect free: the
 * decision is `canAccessField`, the label is explanatory only.
 */
export function explainFieldPermissions(
  fields: readonly FieldInstance[],
  user: AccessActor,
): FieldAccessDecision[] {
  const out: FieldAccessDecision[] = [];
  collectDecisions(fields, user, "", true, true, out);
  return out;
}

/**
 * Collection-level dry-run: what this actor can read and write, and the exact
 * paths the read redactor / write guard will act on. Admins get an all-true
 * matrix; unguarded collections still list every field as allowed.
 */
export function explainCollectionAccess(
  fields: readonly FieldInstance[],
  user: AccessActor,
): CollectionAccessExplanation {
  const decisions = explainFieldPermissions(fields, user);
  const readDenied: string[] = [];
  const writeDenied: string[] = [];
  for (const decision of decisions) {
    if (!decision.read) readDenied.push(decision.path);
    if (!decision.write) writeDenied.push(decision.path);
  }
  return { role: user?.role || "public", fields: decisions, readDenied, writeDenied };
}

/**
 * True when any field in the schema declares per-field restrictions
 * (`readRoles` / `writeRoles` / `requiredAuth` / hidden / `permissions.visibility: "private"`).
 * Collections without guarded fields skip the write guard entirely (zero cost).
 * Pre-compiled via WeakMap for O(1) zero-allocation lookup on hot write paths.
 */
export function hasGuardedFields(fields: FieldInstance[]): boolean {
  if (!fields || fields.length === 0) return false;
  const cached = guardedFieldsWeakMap.get(fields);
  if (cached !== undefined) return cached;

  let isGuarded = false;
  for (const field of fields) {
    if (fieldDeclaresGuardDeep(field)) {
      isGuarded = true;
      break;
    }
  }

  guardedFieldsWeakMap.set(fields, isGuarded);
  return isGuarded;
}

// Schema-field memo: schema changes are rare (collection-builder save /
// refresh), so a short TTL keeps the mutation path DB-free while never
// enforcing against a stale schema for more than 30s.
const fieldSchemaCache = new Map<string, { fields: FieldInstance[]; at: number }>();
const FIELD_SCHEMA_CACHE_TTL_MS = 30_000;
const FIELD_SCHEMA_CACHE_MAX = 64;

/**
 * Returns the field list for a collection (memoized, 30s TTL), or `null` when
 * the collection is unknown or schema loading fails.
 */
export async function getCollectionFields(
  collection: string,
  tenantId: string | null,
): Promise<FieldInstance[] | null> {
  const key = `${tenantId || "global"}:${collection}`;
  const hit = fieldSchemaCache.get(key);
  if (hit && Date.now() - hit.at < FIELD_SCHEMA_CACHE_TTL_MS) return hit.fields;

  try {
    try {
      const { contentStore } = await loadContentRegistryModule();
      const inMemory = contentStore.getCollection(collection, tenantId);
      if (inMemory?.fields && inMemory.fields.length > 0) {
        const fields = inMemory.fields as FieldInstance[];
        if (fieldSchemaCache.size >= FIELD_SCHEMA_CACHE_MAX) {
          const oldest = fieldSchemaCache.keys().next().value;
          if (oldest) fieldSchemaCache.delete(oldest);
        }
        fieldSchemaCache.set(key, { fields, at: Date.now() });
        return fields;
      }
    } catch {
      /* content store may not be initialized yet — fall through to adapter */
    }

    const { dbAdapter } = await loadDbModule();
    // Resolve the single collection by name instead of fetching every schema
    // (listSchemas + find) on a cache miss.
    const res = await dbAdapter.collection.getSchema(collection, tenantId as DatabaseId | null);
    const fields = res?.success && res.data?.fields ? (res.data.fields as FieldInstance[]) : null;
    if (fields && fields.length > 0) {
      // Bound the map — evict the oldest entry when over budget.
      if (fieldSchemaCache.size >= FIELD_SCHEMA_CACHE_MAX) {
        const oldest = fieldSchemaCache.keys().next().value;
        if (oldest) fieldSchemaCache.delete(oldest);
      }
      fieldSchemaCache.set(key, { fields, at: Date.now() });
    }
    return fields;
  } catch (err) {
    logger.warn(`[FieldWriteGuard] Schema load failed for ${collection}:`, err);
    return null;
  }
}

/**
 * Enforces the schema-level write guard for a mutation payload. Throws
 * `AppError(403, "FORBIDDEN")` + `UNAUTHORIZED_ACCESS` audit event when the
 * caller's role lacks `writeRoles` on any present guarded field. Admin /
 * system callers and collections without guarded fields are skipped (zero
 * cost) — `enforceFieldAccess` also fast-paths admin internally.
 */
export async function assertWriteAllowed(
  fields: FieldInstance[],
  body: Record<string, unknown>,
  user: User | { _id: string; role: string } | null | undefined,
  context?: {
    collectionName?: string;
    entryId?: string;
    tenantId?: string;
    existingEntry?: Record<string, unknown>;
  },
): Promise<void> {
  if (!fields || fields.length === 0) return;
  if (!hasGuardedFields(fields)) return;

  // On PATCH/update, only enforce write permission on fields whose value actually changed.
  let payloadToCheck = body;
  if (context?.existingEntry) {
    const existing = context.existingEntry;
    const changed: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(body)) {
      if (!Object.hasOwn(existing, key) || JSON.stringify(val) !== JSON.stringify(existing[key])) {
        changed[key] = val;
      }
    }
    if (Object.keys(changed).length === 0) return;
    payloadToCheck = changed;
  }

  await enforceFieldAccess(fields, payloadToCheck, user, "write", context);
}
