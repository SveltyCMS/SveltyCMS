/**
 * @file src/routes/(app)/dashboard/widgets/logs/log-list.ts
 * @description Normalizes the `/api/dashboard/logs` response for the widget.
 *
 * Features:
 * - reads the paginated `{ logs }` envelope
 * - still accepts a bare array for older deployments
 *
 * The endpoint returns `{ logs, total, page, hasMore }`; the widget expected a
 * bare list and rendered "No logs recorded yet" even with 50 rows in the body.
 */

export interface LogEntry {
  timestamp: string;
  level: string;
  message: string;
  messageHtml?: string;
  actor?: string;
  args?: unknown[];
}

/**
 * Accepts either the paginated envelope (`{ logs: [...] }`) or a bare array, so
 * the widget works with both the current handler and older deployments.
 */
export function toLogEntries(data: unknown): LogEntry[] {
  if (Array.isArray(data)) return data as LogEntry[];
  if (data && typeof data === "object") {
    const logs = (data as { logs?: unknown }).logs;
    if (Array.isArray(logs)) return logs as LogEntry[];
  }
  return [];
}
