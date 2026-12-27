/**
 * @file src/routes/(app)/config/collectionbuilder/collectionbuilder-utils.ts
 * @description Pure utility functions extracted from the Collection Builder page
 * for unit testability. No DOM or store dependencies.
 *
 * ### Features:
 * - Tree traversal for descendant ID collection
 * - Slug generation with deduplication
 * - Fail-closed payload parsers for remotes / form actions
 * - Minimum-viable guards for new builder entities (collection / category)
 */

import type { ContentNodeInput, ContentNodeOperation } from "@src/content/types";

const NODE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OP_TYPES = new Set(["create", "delete", "move", "rename", "update"]);
const MAX_COLLECTION_BUILDER_IDS = 200;
const MAX_COLLECTION_BUILDER_OPS = 500;

/** Parse a JSON array from a form field. Returns null on missing/invalid JSON. */
export function parseJsonArray(raw: FormDataEntryValue | null): unknown[] | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Validate a list of content-node ids (UUIDs, slugs, dotted paths). */
export function parseIdList(ids: unknown): string[] | null {
  if (!Array.isArray(ids) || ids.length > MAX_COLLECTION_BUILDER_IDS) return null;
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !NODE_ID_RE.test(id)) return null;
    out.push(id);
  }
  return out;
}

/** Validate GUI structure operations before they hit LocalCMS. */
export function parseOperations(ops: unknown): ContentNodeOperation[] | null {
  if (!Array.isArray(ops) || ops.length > MAX_COLLECTION_BUILDER_OPS) return null;
  const out: ContentNodeOperation[] = [];
  for (const raw of ops) {
    if (!raw || typeof raw !== "object") return null;
    const type = (raw as { type?: unknown }).type;
    const node = (raw as { node?: unknown }).node;
    if (typeof type !== "string" || !OP_TYPES.has(type)) return null;
    if (!node || typeof node !== "object") return null;
    const path = (node as { path?: unknown }).path;
    if (typeof path !== "string") return null;
    out.push({
      type: type as ContentNodeOperation["type"],
      node: node as ContentNodeInput,
    });
  }
  return out;
}

/**
 * Widget list as persisted by the collection builder: an ORDERED ARRAY.
 *
 * The builder posts and re-displays `fields` in display order, so the array
 * index *is* the order. Anything that re-keys the list (e.g. an index-keyed
 * object map) loses that contract: `JSON.stringify` emits integer-like keys in
 * ascending numeric order, so a list whose positions do not match its display
 * order is silently re-sorted on write and comes back reordered after reload.
 */
export type OrderedWidgetList = Record<string, unknown>[];

/** Transient UI-only keys that must never reach a collection file. */
const TRANSIENT_WIDGET_KEYS = new Set(["_dragId", "__fieldIndex"]);

/**
 * Normalise a decoded `fields` payload into the ordered list shape.
 *
 * Accepts the array the builder posts and the legacy index-keyed map written by
 * earlier builds (one-way migration: the next save persists an ordered array).
 * Returns `null` for shapes the builder cannot persist.
 */
export function normalizeCollectionFieldsPayload(parsed: unknown): OrderedWidgetList | null {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Object.values(parsed as Record<string, unknown>)
      : null;
  if (!list) return null;
  return list.filter((field) => !!field && typeof field === "object") as OrderedWidgetList;
}

/**
 * Serialise the widget list for the `saveCollection` action — order preserved,
 * transient drag/inspector bookkeeping stripped, non-object entries dropped.
 *
 * The payload is client-supplied, so a stray string / number / null / nested
 * array entry reaches this function in practice. `Object.entries("abc")` yields
 * character entries, which would persist a field that is really
 * `{"0":"a","1":"b","2":"c"}` — so anything that is not a plain object is dropped
 * instead of being re-keyed.
 */
const ZERO_MEANS_UNSET_KEYS = new Set([
  "minLength",
  "maxLength",
  "step",
  "rows",
  "cols",
  "maxFiles",
  "maxSize",
]);

/**
 * Strip transient UI bookkeeping and unset optional settings (`''`, `null`, `undefined`,
 * and `0` for length/step/limit settings where `0` represents "unset") from a field schema.
 */
export function sanitizeFieldSchemaSettings(
  field: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(field)) {
    if (TRANSIENT_WIDGET_KEYS.has(key)) continue;
    if (value === undefined || value === null || value === "") continue;
    if (ZERO_MEANS_UNSET_KEYS.has(key) && value === 0) continue;

    if (key === "validation" && typeof value === "object" && !Array.isArray(value)) {
      const nextValidation: Record<string, unknown> = {};
      for (const [vKey, vVal] of Object.entries(value as Record<string, unknown>)) {
        if (vVal === undefined || vVal === null || vVal === "") continue;
        if (ZERO_MEANS_UNSET_KEYS.has(vKey) && vVal === 0) continue;
        nextValidation[vKey] = vVal;
      }
      if (Object.keys(nextValidation).length > 0) {
        cleaned.validation = nextValidation;
      }
      continue;
    }

    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Validate a field schema before saving in Collection Builder.
 */
export function validateFieldSchema(field: Record<string, unknown>): {
  ok: boolean;
  errors: Record<string, string>;
} {
  const errors: Record<string, string> = {};
  const label = typeof field.label === "string" ? field.label.trim() : "";
  const dbFieldName = typeof field.db_fieldName === "string" ? field.db_fieldName.trim() : "";

  if (!label) {
    errors.label = "Field label is required";
  }
  if (!dbFieldName) {
    errors.db_fieldName = "Database field name is required";
  } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbFieldName)) {
    errors.db_fieldName = "Database field name must be a valid identifier";
  }

  const minLength = typeof field.minLength === "number" ? field.minLength : undefined;
  const maxLength = typeof field.maxLength === "number" ? field.maxLength : undefined;
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    errors.minLength = "Minimum length cannot exceed maximum length";
  }

  const min = typeof field.min === "number" ? field.min : undefined;
  const max = typeof field.max === "number" ? field.max : undefined;
  if (min !== undefined && max !== undefined && min > max) {
    errors.min = "Minimum value cannot exceed maximum value";
  }

  if (typeof field.pattern === "string" && field.pattern.trim()) {
    try {
      new RegExp(field.pattern);
    } catch {
      errors.pattern = "Invalid regular expression pattern";
    }
  }

  return { ok: Object.keys(errors).length === 0, errors };
}

export function serializeCollectionFieldsPayload(fields: readonly unknown[]): string {
  return JSON.stringify(
    fields
      .filter((field) => !!field && typeof field === "object" && !Array.isArray(field))
      .map((field) => sanitizeFieldSchemaSettings(field as Record<string, unknown>)),
  );
}

/**
 * Minimum a collection needs to survive the compilation pipeline: at least one
 * field, and every field resolvable — an identity (`db_fieldName`/`name`) plus
 * a widget/type (see `docs/reference/architecture/compilation-pipeline.mdx`).
 *
 * The compiler and the post-load schema contract tolerate empty fields only as
 * soft “draft” warnings; the builder must not write such stubs in the first
 * place — they provision no columns and reach the runtime as drafts.
 *
 * Accepts the client array shape or the server field-map (`FieldsData`).
 */
/**
 * Detect duplicate database column names (db_fieldName / name).
 * Prevents SQL column collisions and ambiguous schema properties.
 */
export function findDuplicateDatabaseFieldNames(fields: unknown): string[] {
  const list = Array.isArray(fields)
    ? fields
    : fields && typeof fields === "object"
      ? Object.values(fields as Record<string, unknown>)
      : [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const f = raw as { db_fieldName?: unknown; name?: unknown };
    const name =
      typeof f.db_fieldName === "string" && f.db_fieldName.trim()
        ? f.db_fieldName.trim().toLowerCase()
        : typeof f.name === "string" && f.name.trim()
          ? f.name.trim().toLowerCase()
          : "";
    if (!name) continue;
    if (seen.has(name)) {
      duplicates.add(name);
    } else {
      seen.add(name);
    }
  }

  return Array.from(duplicates);
}

export function validateMinimumCollectionFields(
  fields: unknown,
): { ok: true } | { ok: false; message: string } {
  const list = Array.isArray(fields)
    ? fields
    : fields && typeof fields === "object"
      ? Object.values(fields as Record<string, unknown>)
      : [];

  if (list.length === 0) {
    return {
      ok: false,
      message:
        "Add at least one field before saving — a collection without fields provisions no columns and loads as a draft.",
    };
  }

  for (const [index, raw] of list.entries()) {
    if (!raw || typeof raw !== "object") {
      return { ok: false, message: `Field ${index + 1} is not a valid field definition.` };
    }
    const field = raw as {
      db_fieldName?: unknown;
      name?: unknown;
      label?: unknown;
      type?: unknown;
      widget?: unknown;
    };
    const identity =
      typeof field.db_fieldName === "string" && field.db_fieldName.trim()
        ? field.db_fieldName.trim()
        : typeof field.name === "string" && field.name.trim()
          ? field.name.trim()
          : "";
    const label = typeof field.label === "string" && field.label.trim() ? field.label.trim() : "";

    if (!identity) {
      return {
        ok: false,
        message: `Field ${index + 1}${label ? ` (“${label}”)` : ""} needs a database field name (db_fieldName) before saving.`,
      };
    }

    const widget = field.widget;
    const hasWidget =
      (typeof widget === "string" && widget.trim().length > 0) ||
      (widget != null &&
        typeof widget === "object" &&
        [
          (widget as { Name?: unknown }).Name,
          (widget as { name?: unknown }).name,
          (widget as { type?: unknown }).type,
        ].some((value) => typeof value === "string" && value.trim().length > 0)) ||
      (typeof field.type === "string" && field.type.trim().length > 0);

    if (!hasWidget) {
      return { ok: false, message: `Field “${identity}” needs a widget (type) before saving.` };
    }
  }

  const duplicates = findDuplicateDatabaseFieldNames(list);
  if (duplicates.length > 0) {
    return {
      ok: false,
      message: `Duplicate database field name: "${duplicates.join(", ")}". Each field must have a unique identifier.`,
    };
  }

  return { ok: true };
}

/**
 * Minimum for a builder structural node: a path, and — where the operation
 * carries the node identity (create/rename/update) — a non-empty name. Empty
 * names previously persisted as unreachable tree junk.
 */
export function validateStructureOperation(op: ContentNodeOperation): string | null {
  const node = op.node as ContentNodeInput;
  const name = typeof node.name === "string" ? node.name.trim() : "";
  const path = typeof node.path === "string" ? node.path.trim() : "";

  if (!path) {
    return "A structure node needs a path before it can be saved.";
  }
  if ((op.type === "create" || op.type === "rename" || op.type === "update") && !name) {
    return node.nodeType === "category"
      ? "A category needs a name before it can be saved."
      : "A collection node needs a name before it can be saved.";
  }
  return null;
}

/** Collect category id and all descendant node ids from a flat node list. */
export function getDescendantIds(
  categoryId: string,
  flat: {
    _id?: { toString(): string } | string;
    parentId?: { toString(): string } | string;
  }[],
): string[] {
  const idSet = new Set<string>();
  const add = (id: string) => {
    if (idSet.has(id)) return;
    idSet.add(id);
    flat.filter((n) => String(n.parentId ?? "") === id).forEach((n) => add(String(n._id ?? "")));
  };
  add(categoryId);
  return Array.from(idSet);
}

/**
 * Generate a unique URL-safe path from a category name.
 * Deduplicates against existing paths.
 */
export function uniquePathForCategory(
  name: string,
  existingPaths: Set<string> = new Set(),
): string {
  const slug =
    name
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9-]/g, "") || "category";
  let path = `/${slug}`;
  let n = 1;
  while (existingPaths.has(path.toLowerCase())) {
    path = `/${slug}-${n}`;
    n += 1;
  }
  return path;
}

// --- Field name helpers -------------------------------------------------------

/**
 * Derive a database field name from a free-text field label.
 * "Team Member" -> "team_member", "Größe" -> "grosse". Returns "" when the
 * label has no usable characters so callers can keep the previous name.
 */
export function labelToDbFieldName(label: string): string {
  const ascii = String(label ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss");
  const slug = ascii
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) return "";
  return /^[0-9]/.test(slug) ? `f_${slug}` : slug;
}

/**
 * Return `base` when unused, otherwise `base_1`, `base_2`, … (case-insensitive).
 * The root is never concatenated with itself, so a label never yields
 * doubled names such as "namename".
 */
export function uniqueDbFieldName(base: string, existing: readonly string[]): string {
  const root = (base.trim() || "field").toLowerCase();
  const taken = new Set(existing.map((name) => name.trim().toLowerCase()));
  if (!taken.has(root.toLowerCase())) return root;
  let n = 1;
  let candidate = `${root}_${n}`;
  while (taken.has(candidate.toLowerCase())) candidate = `${root}_${++n}`;
  return candidate;
}

/**
 * Field-level settings every collection widget understands, independent of the
 * keys its own `GuiSchema` declares. Widgets such as MediaUpload list only
 * their widget-specific options in `GuiSchema`; when the save path copied just
 * those keys, label, db_fieldName, required and translated were dropped and the
 * field fell back to `unnamed_field` / "Unnamed Field".
 */
const COMMON_WIDGET_CONFIG_KEYS = [
  "label",
  "db_fieldName",
  "required",
  "translated",
  "icon",
  "helper",
  "width",
  "placeholder",
  "default",
] as const;

/**
 * Keys of the widget config passed to the generated `widgets.<Name>({...})` call:
 * the widget's own GuiSchema keys plus the common field settings above.
 */
export function widgetConfigKeys(guiSchemaKeys: Iterable<string>): string[] {
  const keys = new Set<string>(COMMON_WIDGET_CONFIG_KEYS);
  for (const key of guiSchemaKeys) keys.add(key);
  return [...keys];
}

/**
 * Coerce the boolean field flags saved from the widget dialog. A field created
 * from the palette starts without them (`undefined`), and widget defaults later
 * turned that into `translated: true` for Input/RichText even though the user
 * never marked the field as translated (stray "EN 50% / DE 50%" badge).
 */
export function normalizeWidgetFlags<T extends Record<string, unknown>>(
  field: T,
): T & { required: boolean; translated: boolean } {
  return { ...field, required: Boolean(field.required), translated: Boolean(field.translated) };
}

/**
 * Validates that every field declaring a `relation` target references an existing
 * collection (matched case-insensitively by collection name, slug, or `_id`,
 * including the collection currently being saved for self-relations).
 */
export function validateRelationTargets(
  fields: readonly Record<string, unknown>[],
  knownCollectionIdentifiers: Iterable<string>,
): { ok: true } | { ok: false; message: string; invalidTargets: string[] } {
  const known = new Set<string>();
  for (const id of knownCollectionIdentifiers) {
    const normalized = String(id ?? "")
      .trim()
      .toLowerCase();
    if (normalized) known.add(normalized);
  }

  const invalidTargets: string[] = [];
  for (const field of fields) {
    const rawTarget = field.relation;
    if (typeof rawTarget !== "string") continue;
    const trimmed = rawTarget.trim();
    if (!trimmed) continue;
    if (!known.has(trimmed.toLowerCase())) {
      invalidTargets.push(trimmed);
    }
  }

  if (invalidTargets.length > 0) {
    const unique = [...new Set(invalidTargets)];
    return {
      ok: false,
      invalidTargets: unique,
      message: `Relation target collection not found: ${unique.join(", ")}`,
    };
  }
  return { ok: true };
}
