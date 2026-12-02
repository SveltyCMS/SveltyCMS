/**
 * @file src/content/status.ts
 * @description Canonical content status vocabulary, shared by client and server.
 *
 * The stored vocabulary is `StatusTypes` — a row's `status` column holds one of
 * `archive | draft | publish | schedule | unpublish | clone | delete` (see
 * `src/databases/auth/constants.ts`). External systems (WordPress, Ghost, Strapi,
 * hand-written API calls) keep sending the adjective form `"published"` for live
 * content. Writing that verbatim splits the vocabulary in two: a row is written
 * as `"published"` while every publication query filters on `"publish"`, so the
 * row exists but is invisible on every public list.
 *
 * `normaliseContentStatus()` is the single place that converges the spellings.
 * Use it at the WRITE boundary (importers, API payloads) and wherever a caller's
 * requested filter is turned into a query. Row-level checks use
 * `isPublishedStatusValue()`, which accepts both spellings so legacy rows stay
 * readable until `scripts/content-status-repair.ts` has migrated them.
 *
 * No imports (safe in any runtime).
 */

export const StatusTypes = {
  archive: "archive",
  draft: "draft",
  publish: "publish",
  unpublish: "unpublish",
  schedule: "schedule",
  clone: "clone",
  delete: "delete",
} as const;

export type StatusType = (typeof StatusTypes)[keyof typeof StatusTypes];

/** Legacy spelling some importers and API clients still send for live content. */
export const LEGACY_PUBLISHED_STATUS = "published";

/**
 * Every status value that means "live", canonical spelling first.
 * Single source for query filters (`$in`) — never re-list these literals elsewhere.
 */
export const PUBLISHED_STATUS_VALUES: readonly string[] = [
  StatusTypes.publish,
  LEGACY_PUBLISHED_STATUS,
];

/** Same vocabulary as a Set, for row-level checks. */
export const PUBLISHED_STATUS_VALUE_SET: ReadonlySet<string> = new Set(PUBLISHED_STATUS_VALUES);

/**
 * Accepted spellings -> stored vocabulary. Keys are lower-case; unknown values
 * are reported, never silently rewritten.
 */
const STATUS_ALIASES: Readonly<Record<string, StatusType>> = {
  publish: StatusTypes.publish,
  published: StatusTypes.publish,
  draft: StatusTypes.draft,
  unpublish: StatusTypes.unpublish,
  archive: StatusTypes.archive,
  archived: StatusTypes.archive,
  schedule: StatusTypes.schedule,
  clone: StatusTypes.clone,
  delete: StatusTypes.delete,
};

/**
 * Normalise a status value to the stored vocabulary.
 *
 * - `"publish"` / `"published"` / `"PUBLISHED"` -> `"publish"`
 * - `"archived"` -> `"archive"`, known values are case-insensitive
 * - unknown values are returned trimmed but unchanged (caller decides), `null`
 *   when the value is missing or blank
 *
 * Never throws: every branch returns a value the caller can act on.
 */
export function normaliseContentStatus(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  return STATUS_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * True when a row's `status` means "live". Accepts both the canonical `"publish"`
 * and the legacy `"published"` so rows written before the repair stayed visible.
 */
export function isPublishedStatusValue(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return PUBLISHED_STATUS_VALUE_SET.has(value.trim().toLowerCase());
}
