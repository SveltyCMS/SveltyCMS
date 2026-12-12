/**
 * @file src/routes/(app)/config/collectionbuilder/collectionbuilder-dirty.ts
 * @description Baseline comparison for the Collection Builder's unsaved-changes
 * guard. The builder stages every node of a drag as a pending `move` operation,
 * so `nodesToSave` alone is not evidence that the persisted hierarchy changed.
 * This helper answers the only question the leave guard should ask: does the
 * visible draft differ from the structure this page last loaded/saved?
 *
 * ### Features:
 * - Order-sensitive flat-list comparison (identity + parent + order + name)
 * - Category / collection shape compared (icon, description, translations, collectionDef)
 * - Volatile bookkeeping (`updatedAt`, `createdAt`, `_rev`, `__*`) and functions ignored
 * - No `JSON.stringify` of live Svelte proxies and no `any`
 */

/**
 * Structural view of a content node. Every field is optional because the guard
 * reads only the persisted snapshot, and the builder hands in server-serialized
 * nodes rather than full `ContentNode` entities (timestamps are not serialized).
 */
export interface StructureNodeSnapshot {
  _id?: unknown;
  parentId?: unknown;
  name?: unknown;
  path?: unknown;
  slug?: unknown;
  source?: unknown;
  nodeType?: unknown;
  order?: unknown;
  icon?: unknown;
  description?: unknown;
  translations?: unknown;
  children?: readonly StructureNodeSnapshot[] | null;
  collectionDef?: unknown;
}

/** Fields that change without changing the persisted layout. */
const VOLATILE_KEYS = new Set([
  "_rev",
  "updatedAt",
  "createdAt",
  "deletedAt",
  "deletedBy",
  "isDeleted",
  "position",
]);

function isIgnoredKey(key: string): boolean {
  return VOLATILE_KEYS.has(key) || key.startsWith("__");
}

function isObjectLike(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function idKey(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

function textKey(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

function orderKey(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Stable deep compare for the shape fields that are safe to compare exactly
 * (`translations`, `collectionDef`). Functions are ignored — schema hooks and
 * action runners are behaviour, not layout — and cyclic pairs are treated as
 * already visited so a schema graph cannot loop.
 */
function sameDeep(
  a: unknown,
  b: unknown,
  seen: WeakMap<object, WeakSet<object>> = new WeakMap(),
): boolean {
  if (Object.is(a, b)) return true;
  // Hooks / action runners land in `collectionDef`; they never describe layout.
  if (typeof a === "function" || typeof b === "function") return true;
  if (!isObjectLike(a) || !isObjectLike(b)) return false;

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }

  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;

  let visited = seen.get(a);
  if (!visited) {
    visited = new WeakSet();
    seen.set(a, visited);
  }
  if (visited.has(b)) return true;
  visited.add(b);

  if (aIsArray) {
    const left = a as readonly unknown[];
    const right = b as readonly unknown[];
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameDeep(left[index], right[index], seen)) return false;
    }
    return true;
  }

  if (!isPlainObject(a) || !isPlainObject(b)) {
    // Class instances (database ids, rich values) expose no enumerable shape
    // here, so compare their string identity instead of treating them as equal.
    return String(a) === String(b);
  }

  const aKeys = Object.keys(a).filter((key) => !isIgnoredKey(key));
  const bKeys = Object.keys(b).filter((key) => !isIgnoredKey(key));
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    if (!sameDeep(a[key], b[key], seen)) return false;
  }
  return true;
}

function sameChildren(
  a: readonly StructureNodeSnapshot[] | null | undefined,
  b: readonly StructureNodeSnapshot[] | null | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameNode(left[index], right[index])) return false;
  }
  return true;
}

/** Compare one node's identity, tree position and category/collection shape. */
function sameNode(a: StructureNodeSnapshot, b: StructureNodeSnapshot): boolean {
  if (a === b) return true;
  return (
    idKey(a._id) === idKey(b._id) &&
    idKey(a.parentId) === idKey(b.parentId) &&
    orderKey(a.order) === orderKey(b.order) &&
    textKey(a.name) === textKey(b.name) &&
    textKey(a.path) === textKey(b.path) &&
    textKey(a.slug) === textKey(b.slug) &&
    textKey(a.source) === textKey(b.source) &&
    textKey(a.nodeType) === textKey(b.nodeType) &&
    textKey(a.icon) === textKey(b.icon) &&
    textKey(a.description) === textKey(b.description) &&
    sameDeep(a.translations ?? [], b.translations ?? []) &&
    sameDeep(a.collectionDef ?? null, b.collectionDef ?? null) &&
    sameChildren(a.children, b.children)
  );
}

/**
 * Whether the live draft differs structurally from the persisted baseline.
 *
 * Returns `false` for a missing or empty baseline: before the builder has a
 * loaded structure there is nothing to be unsaved, so navigation must not be
 * intercepted (the E2E RBAC flows navigate right after opening the page).
 *
 * Reordering is detected by list position *and* the persisted `order`/`parentId`
 * fields; additions/removals by length/identity. Volatile metadata and functions
 * are ignored by `sameDeep`, so a refreshed `updatedAt` never marks the tree dirty.
 */
export function isStructureDirty(
  baseline: readonly StructureNodeSnapshot[] | null | undefined,
  current: readonly StructureNodeSnapshot[] | null | undefined,
): boolean {
  const base = baseline ?? [];
  if (base.length === 0) return false;

  const next = current ?? [];
  if (base.length !== next.length) return true;

  for (let index = 0; index < base.length; index += 1) {
    if (!sameNode(base[index], next[index])) return true;
  }
  return false;
}
