/**
 * @file src/routes/(app)/dashboard/widgets/logs/log-list.ts
 * @description Normalises the `/api/dashboard/logs` payload into `LogEntry[]`.
 *
 * The endpoint has returned several shapes over time (a bare array, and an
 * envelope in `data`/`logs`/`entries`). The widget only needs a stable list of
 * entries, so the mapping is deliberately defensive: anything that cannot be
 * read as an entry is dropped instead of rendering `undefined` rows.
 */

export interface LogEntry {
  timestamp: string;
  level: string;
  message: string;
  messageHtml?: string;
  actor?: string;
  args?: unknown[];
}

const LIST_KEYS = ["logs", "entries", "items", "data", "results"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** Pull the entry array out of a bare array or any known envelope. */
function unwrap(raw: unknown, depth = 0): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = asRecord(raw);
  if (!record || depth > 2) return [];
  for (const key of LIST_KEYS) {
    const candidate = record[key];
    if (Array.isArray(candidate)) return candidate;
    if (asRecord(candidate)) {
      const nested = unwrap(candidate, depth + 1);
      if (nested.length) return nested;
    }
  }
  return [];
}

function toEntry(value: unknown): LogEntry | null {
  const row = asRecord(value);
  if (!row) return null;

  const message = asString(row.message) ?? asString(row.msg) ?? "";
  const timestamp = asString(row.timestamp) ?? asString(row.time) ?? asString(row.created_at) ?? "";
  const level = (asString(row.level) ?? asString(row.severity) ?? "info").toLowerCase();

  // An entry without a message carries no information for the viewer.
  if (!message && !timestamp) return null;

  const entry: LogEntry = { timestamp, level, message };

  const messageHtml = asString(row.messageHtml) ?? asString(row.message_html);
  if (messageHtml) entry.messageHtml = messageHtml;

  const actor = asString(row.actor) ?? asString(row.user) ?? asString(row.username);
  if (actor) entry.actor = actor;

  if (Array.isArray(row.args)) entry.args = row.args;

  return entry;
}

/**
 * Map any supported payload shape to a clean entry list, newest first.
 * Ordering only happens when every entry carries a comparable timestamp.
 */
export function toLogEntries(raw: unknown): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const item of unwrap(raw)) {
    const entry = toEntry(item);
    if (entry) entries.push(entry);
  }

  const comparable = entries.length > 1 && entries.every((e) => e.timestamp.length >= 10);
  if (comparable) {
    entries.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
  }

  return entries;
}
