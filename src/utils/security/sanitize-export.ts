/**
 * @file src/utils/security/sanitize-export.ts
 * @description The single recursive sanitizer for data that leaves the system
 * through a backup or a content-package export.
 *
 * Both export paths used to carry their own copy: the backup copy knew about
 * `accessToken`/`refreshToken` but did not descend into arrays, and the
 * content-package copy descended into arrays but had a narrower field list.
 * A nested `[{ refreshToken }]` therefore survived one path or the other.
 *
 * ### Features
 * - One union field list shared by every export path
 * - Recurses objects AND array elements
 * - Depth-capped so a hostile/cyclic-looking document cannot exhaust the stack
 * - Drops `$`-prefixed keys (Mongo operators) and `__proto__` (prototype pollution)
 * - Leaves `Date` / binary / BSON scalar values intact: they own their serialization
 */

/** Fields stripped wherever they appear in an exported document. */
export const SENSITIVE_EXPORT_FIELDS: ReadonlySet<string> = new Set([
  "password",
  "passwordHash",
  "hashedPassword",
  "secret",
  "token",
  "apiKey",
  "privateKey",
  "encryptionKey",
  "jwtSecret",
  "refreshToken",
  "accessToken",
]);

/**
 * Maximum container nesting that is still traversed. Documents deeper than this
 * are truncated to `null`: dropping data is always safer than emitting an
 * unvisited subtree that may hold a secret.
 */
export const SENSITIVE_EXPORT_MAX_DEPTH = 32;

function isLeafObject(value: object): boolean {
  if (value instanceof Date) return true;
  if (ArrayBuffer.isView(value)) return true;
  // BSON scalar wrappers (ObjectId, Decimal128, …) serialize through toJSON();
  // flattening them into their internal buffers would corrupt the export.
  if ((value as { _bsontype?: unknown })._bsontype) return true;
  return false;
}

function sanitizeValue(value: unknown, depth: number, maxDepth: number): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= maxDepth) return null;
  if (isLeafObject(value)) return value;

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, maxDepth));
  }

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    // `$`-prefixed keys are query operators, `__proto__` is a pollution vector;
    // neither belongs in an exported document.
    if (key.startsWith("$") || key === "__proto__") continue;
    if (SENSITIVE_EXPORT_FIELDS.has(key)) continue;
    result[key] = sanitizeValue(source[key], depth + 1, maxDepth);
  }
  return result;
}

/**
 * Returns a sanitized deep copy of `value`. Safe for whole documents, nested
 * objects, arrays and primitives; never mutates the input.
 */
export function sanitizeExportValue<T>(value: T, maxDepth = SENSITIVE_EXPORT_MAX_DEPTH): T {
  return sanitizeValue(value, 0, maxDepth) as T;
}

/** Convenience wrapper for a single collection/document row. */
export function sanitizeExportRecord(
  record: Record<string, unknown>,
  maxDepth = SENSITIVE_EXPORT_MAX_DEPTH,
): Record<string, unknown> {
  return sanitizeExportValue(record, maxDepth);
}
