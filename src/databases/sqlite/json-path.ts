/**
 * @file src/databases/sqlite/json-path.ts
 * @description Safe SQLite JSON path construction for key-level patch expressions.
 *
 * A raw `$.${key}` path is ambiguous: a key containing `.`, `[` or `"` changes
 * the path and writes a nested member instead of the intended top-level key.
 * Quoted labels (`$."a.b"`) address exactly the stored field name.
 *
 * Features:
 * - Plain-identifier fast path (`$.key`) for the common case
 * - Quoted-label path (`$."key"`) for arbitrary stored field names
 * - Backslash and double-quote escaping per SQLite's JSON path grammar
 */

const PLAIN_JSON_KEY = /^[A-Za-z0-9_]+$/;

/**
 * Escapes one path label per SQLite's JSON path grammar: inside a quoted label a
 * backslash escapes the next character, so both `\` and `"` must be escaped
 * (with `\` first, otherwise the escape backslash separates a quote).
 */
export function escapeSqliteJsonPathLabel(label: string): string {
  return label.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds a SQLite JSON path addressing exactly `key` as a top-level member.
 *
 * Quoted labels are part of SQLite's JSON path syntax, so no key is rejected —
 * inside a quoted label a backslash escapes the next character, hence `\` and
 * `"` are escaped.
 */
export function buildSqliteJsonPath(key: string): string {
  if (PLAIN_JSON_KEY.test(key)) return `$.${key}`;
  return `$."${escapeSqliteJsonPathLabel(key)}"`;
}
