/**
 * @file src/databases/core/drizzle-sql-helpers.ts
 * @description Pure functions and constants for Drizzle SQL database adapters, avoiding class-level dialect checks.
 *
 * Responsibilities:
 * - Define shared table aliases and system collections.
 * - Fused query parsing + SQL condition building (no intermediate IR objects for hot paths).
 * - Map query filters to SQL where clauses without dialect branching (for..in, direct translate).
 *
 * Features:
 * - stateless table/column mappings
 * - query translation engine wrapper
 * - physical select projectors
 * - dialect-hinted case-insensitive filter compilation (`$ieq` / `$nieq` /
 *   `$contains` / `$nicontains`), with `lower()` retained wherever equivalence
 *   cannot be proven
 * - case-insensitive equality index selection and DDL (SQLite `COLLATE NOCASE`,
 *   PostgreSQL `lower(col)` + `pg_trgm`)
 */

import {
  and,
  or,
  type Column,
  eq,
  inArray,
  notInArray,
  isNull,
  ne,
  gt,
  gte,
  lt,
  lte,
  type SQL,
  getTableColumns,
  getTableName,
  sql,
  asc,
  desc,
} from "drizzle-orm";
import type { FindOptions } from "../db-interface";
import {
  acquireConditionsArray,
  applyTenantFilter,
  assertSafeSqlIdentifier,
  safeDate,
} from "./relational-utils";
import { normalizeSortDirection } from "./page-utils";
import { logger } from "@utils/logger";

/**
 * Portable filter keys emitted by `compileBooleanFilterGroup` (`boolean-filter`)
 * versus their Mongo-style `$` spelling. The REST / bracket pipeline rewrites
 * these upstream, but the `filterLogic` advanced-filter path can hand the bare
 * keys straight through — so translate them here (fail-closed: anything else is
 * still treated as the existing whole-value `$eq`, which the filterable-fields
 * guard rejects before a driver bind error can occur).
 */
const PORTABLE_OPERATOR_TO_MONGO: Readonly<Record<string, string>> = Object.freeze({
  ne: "$ne",
  gt: "$gt",
  gte: "$gte",
  lt: "$lt",
  lte: "$lte",
});

/**
 * Sentinel for the raw point-read fast path.
 * `null` from `rawFindById` means "SELECT ran and matched 0 rows" (absent);
 * `RAW_DECLINED` means "the raw path could not run" (fall back to Drizzle).
 */
export const RAW_DECLINED: unique symbol = Symbol("SveltyCMS.RAW_DECLINED");
export type RawFindResult<T> = T | null | typeof RAW_DECLINED;

/**
 * Universal Drizzle write executor across SQLite (.run()), LibSQL (.run()), and PostgreSQL/MariaDB (thenable).
 */
export async function executeWrite<T extends { run?: () => Promise<unknown> }>(
  builder: T,
): Promise<{
  changes?: number;
  rowsAffected?: number;
  rowCount?: number;
  count?: number;
  affectedRows?: number;
}> {
  return (typeof builder.run === "function" ? await builder.run() : await (builder as any)) as any;
}

/**
 * Rows a Drizzle write actually touched, or `null` when the driver's shape is
 * not recognized.
 *
 * Drivers disagree: postgres.js returns `{ count }`, SQLite `{ changes }`, while
 * drizzle's mysql2 session returns the raw mysql2 tuple
 * `[ResultSetHeader, FieldPacket[]]`. Reading `.affectedRows` straight off that
 * tuple yields `undefined`, which was silently coerced to `0` — so on
 * MariaDB/MySQL every `updateMany` reported zero rows changed even when the
 * statement applied. The compare-and-set in `collections.update` relied on that
 * count, concluded its own successful write was a stale version, and answered
 * `409 VERSION_CONFLICT` on an unchanged row.
 *
 * Callers decide the unknown fallback (`0` for a count, `-1` for a sentinel).
 *
 * Order matters: postgres.js returns an array-like `RowList` whose `.count`
 * lives on the ARRAY (so the container is read first), while mysql2 returns a
 * plain tuple whose header object is element `[0]`.
 */
export function rowsAffected(result: unknown): number | null {
  const read = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const raw =
      (value as { count?: unknown }).count ??
      (value as { changes?: unknown }).changes ??
      (value as { rowsAffected?: unknown }).rowsAffected ??
      (value as { rowCount?: unknown }).rowCount ??
      (value as { affectedRows?: unknown }).affectedRows;
    if (raw === undefined || raw === null) return null;
    const count = Number(raw);
    return Number.isFinite(count) ? count : null;
  };

  const direct = read(result);
  if (direct !== null) return direct;
  if (Array.isArray(result) && result.length > 0) return read(result[0]);
  return null;
}

/**
 * Widgets whose data shape is a flat scalar
 * (string/number/boolean) are safe to store as physical columns instead of the
 * JSON `data` blob. Object/array-shaped widgets (group, repeater, seo, tags,
 * media-upload, price, date-range, …) stay in the blob. The field `type` must
 * also be scalar — a string-typed field with an unknown widget stays in the
 * blob (conservative: unknown shapes must not become columns).
 */
const MATERIALIZABLE_WIDGETS = new Set([
  "Input",
  "Textarea",
  "Email",
  "Slug",
  "Number",
  "Select",
  "Radio",
  "Checkbox",
  "Switch",
  "Boolean",
  "DateTime",
  "Date",
  "ColorPicker",
  "PhoneNumber",
  "Rating",
  "RichText",
  "Markdown",
  "URL",
  "Link",
  "Code",
  "Password",
]);

/**
 * Known object/array-shaped widgets — NEVER materialized, even when indexed
 * or unique (a media-upload/group/repeater field must not become a scalar SQL
 * column; that would break its object/array semantics on reads).
 */
const NON_SCALAR_WIDGETS = new Set([
  "MediaUpload",
  "Group",
  "Repeater",
  "Tags",
  "SEO",
  "JsonEditor",
  "Price",
  "Currency",
  "DateRange",
  "Geolocation",
  "Address",
  "RemoteVideo",
  "MegaMenu",
  "Relation",
  "AIEnrichment",
]);

const _widgetNameCache = new Map<string, string>();

function widgetNameOf(field: any): string {
  const raw =
    field?.widget?.Name ??
    field?.widget?.name ??
    (typeof field.widget === "string" ? field.widget : "");
  if (!raw) return "";

  const cached = _widgetNameCache.get(raw);
  if (cached !== undefined) return cached;

  // The GUI builder stores the palette key (kebab-case: "media-upload") in
  // widget.Name on some paths; canonical code schemas use the PascalCase name
  // ("MediaUpload"). Normalize to PascalCase so the allowlists match both.
  const normalized = raw
    .replace(/[-_\s]+/g, " ")
    .replace(/\b\w/g, (c: string) => c.toUpperCase())
    .replace(/\s+/g, "");

  _widgetNameCache.set(raw, normalized);
  return normalized;
}

/**
 * Exact string field types — never coerced through numeric/boolean paths.
 * Their physical types come from `materializedSqlType` (see collection-module).
 */
const EXACT_STRING_FIELD_TYPES: ReadonlySet<string> = new Set([
  "decimal",
  "bigint",
  "calendarDay",
  "bytes",
]);

function isExactStringFieldType(type: unknown): boolean {
  return typeof type === "string" && EXACT_STRING_FIELD_TYPES.has(type);
}

/**
 * True when a schema field is a flat scalar that CAN be materialized as a
 * physical column (capability check — see `shouldMaterializeField` for the
 * policy that decides when columns are actually created).
 */
function isScalarMaterializableField(field: any): boolean {
  if (!field || typeof field !== "object") return false;
  const type = field.type;
  const isExact = isExactStringFieldType(type);
  if (
    !isExact &&
    type !== "string" &&
    type !== "number" &&
    type !== "integer" &&
    type !== "boolean"
  ) {
    return false;
  }
  const widget = widgetNameOf(field);
  if (widget) {
    if (NON_SCALAR_WIDGETS.has(widget)) return false;
    if (!isExact && !MATERIALIZABLE_WIDGETS.has(widget)) return false;
  }
  return true;
}

/**
 * Whether a field becomes a physical column (row-store hybrid).
 *
 * Indexed, unique, and `materialize: true` scalars get a column. So do
 * `number` / `integer` fields: a counter patch (`{ views: n }`) must be
 * `SET "views" = $1`, not a rewrite of the JSON `data` blob. On PostgreSQL
 * that rewrite also maintains the `jsonb_path_ops` GIN index on every bump.
 * Strings and long text stay in the blob — materializing every scalar was
 * measured as PG INSERT +51% and FIND MANY +99%.
 */
export function shouldMaterializeField(field: any): boolean {
  if (!field || typeof field !== "object") return false;
  // AES-GCM ciphertext is non-deterministic — unique/index columns cannot match plaintext.
  if (field.encrypt === true) return false;
  const type = field.type;
  const isNumeric = type === "number" || type === "integer";
  const isExactString = isExactStringFieldType(type);
  const needsColumn =
    field.indexed || field.unique || field.materialize === true || isNumeric || isExactString;
  if (!needsColumn) return false;
  // Explicit opt-in still requires a scalar shape — an object/array widget
  // must never become a scalar SQL column (breaks its shape on reads).
  if (field.materialize === true || isExactString) return isScalarMaterializableField(field);
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
    return false;
  }
  const widget = widgetNameOf(field);
  if (widget && NON_SCALAR_WIDGETS.has(widget)) return false;
  return true;
}

/** System columns — a field must never be registered as a second copy of these. */
const MATERIALIZED_COLUMN_RESERVED = new Set([
  "_id",
  "id",
  "tenantId",
  "status",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "createdAt",
  "updatedAt",
  "collection",
  "slug",
  "locale",
  "publishedAt",
  "data",
]);

/**
 * Physical column types for the fields `shouldMaterializeField` accepts.
 *
 * Values are the shared Drizzle tags (`integer` / `boolean` / `text`) that
 * `createDynamicTableDefinition` maps per dialect. Callers register this map
 * before `getTable` so a boot that skips DDL still writes the column instead
 * of the JSON blob.
 */
export function materializedColumnTypes(fields: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(fields)) return out;
  for (const field of fields as any[]) {
    if (!shouldMaterializeField(field)) continue;
    const fieldName = field?.db_fieldName || field?.label;
    if (
      typeof fieldName !== "string" ||
      !fieldName ||
      MATERIALIZED_COLUMN_RESERVED.has(fieldName)
    ) {
      continue;
    }
    const type = field.type;
    out.set(
      fieldName,
      type === "number" || type === "integer" ? "integer" : type === "boolean" ? "boolean" : "text",
    );
  }
  return out;
}

/**
 * Base columns that earn the covering composite `(tenantId, status, <col>, _id)`.
 * `publishedAt` is the by-convention sort target ("newest first"); `collection`,
 * `slug` and `locale` are equality-lookup columns whose single-column index
 * already serves every filter that uses them.
 */
const COMPOSITE_INDEX_BASE_COLUMNS: ReadonlySet<string> = new Set(["publishedAt"]);

/**
 * Whether a materialized field earns the covering composite index.
 *
 * Materialization and *query* value are different questions. A column is created
 * because it must be queryable at all (`indexed`/`unique`/`materialize`), or
 * because numerics are first-class filter/sort targets. The 4-column covering
 * index is only worth its per-write maintenance when the field is a *declared*
 * query target:
 *   - `indexed: true` — the schema author asked to filter/sort on it, or
 *   - numeric — `listFilterSort`-style lanes sort by numeric columns by default.
 * `unique` / `materialize: true`-only columns keep their single-column index
 * (filtering still works) but never pay for a covering twin.
 *
 * Measured (PostgreSQL 2026-09-28): one extra index on a column an UPDATE does
 * not touch costs ~11–17 % on a 2 000-row UPDATE — HOT is impossible whenever
 * `updatedAt` is indexed and written by every update, so the planner maintains
 * every index on the table.
 */
export function earnsCompositeIndex(field: any): boolean {
  if (!shouldMaterializeField(field)) return false;
  const type = field.type;
  return field.indexed === true || type === "number" || type === "integer";
}

/**
 * Names of the columns that earn the covering composite index for one table
 * (base sort column + eligible fields). Shared by the PostgreSQL, MariaDB and
 * SQLite adapters so all three provision the same index set.
 */
export function buildCompositeIndexColumns(fields: unknown): Set<string> {
  const columns = new Set<string>(COMPOSITE_INDEX_BASE_COLUMNS);
  if (!Array.isArray(fields)) return columns;
  for (const field of fields as any[]) {
    if (!earnsCompositeIndex(field)) continue;
    const name = field?.db_fieldName || field?.label;
    if (name) columns.add(name);
  }
  return columns;
}

/**
 * Scalar widgets whose values are temporal strings — no case-insensitive lookup.
 * A `DateTime` field can carry `type: "string"`, so the materialized column is
 * TEXT and would otherwise pass the text-column check.
 */
const NON_CASE_INSENSITIVE_WIDGETS = new Set(["DateTime", "Date"]);

/**
 * Physical text columns whose case-insensitive predicates earn an index.
 *
 * The engine-specific cheap predicate is `col = ? COLLATE NOCASE` on SQLite and
 * `lower(col) = lower(?)` on PostgreSQL (see `caseInsensitiveComparison`), so
 * the matching tree differs per engine:
 *
 * - SQLite: `CREATE INDEX … ("col" COLLATE NOCASE)` serves the NOCASE form.
 * - PostgreSQL: `CREATE INDEX … (lower("col"))` serves the `lower()` form, and
 *   a second `pg_trgm` GIN tree makes `ILIKE '%x%'` indexable.
 *
 * The index is opt-in (`indexed: true` only): every extra index is maintained on
 * every write, and one extra index on a 2 000-row UPDATE was measured at
 * ~11–17 % (see `earnsCompositeIndex`). Selection reuses
 * `materializedColumnTypes`, so only columns that actually exist as TEXT /
 * VARCHAR are returned — numerics and booleans never qualify, and a text field
 * that was never materialized (or is encrypted) is excluded.
 *
 * MariaDB has no functional indexes (`CREATE INDEX ... (lower(col))` is a syntax
 * error) and its case-insensitive predicates are the plain comparison under the
 * column's CI collation, which the existing btree already serves — no call site.
 */
export function buildCaseInsensitiveIndexColumns(fields: unknown): Set<string> {
  const columns = new Set<string>();
  if (!Array.isArray(fields)) return columns;
  const columnTypes = materializedColumnTypes(fields);
  for (const field of fields) {
    if (!field || typeof field !== "object") continue;
    const record = field as { indexed?: unknown; db_fieldName?: unknown; label?: unknown };
    if (record.indexed !== true) continue;
    const rawName =
      typeof record.db_fieldName === "string" && record.db_fieldName
        ? record.db_fieldName
        : record.label;
    if (typeof rawName !== "string" || !rawName) continue;
    if (columnTypes.get(rawName) !== "text") continue;
    const widget = widgetNameOf(field);
    if (widget && NON_CASE_INSENSITIVE_WIDGETS.has(widget)) continue;
    columns.add(rawName);
  }
  return columns;
}

/** Dialects with functional/expression index support. MariaDB is deliberately absent. */
export type CaseInsensitiveIndexDialect = "sqlite" | "postgresql";

/**
 * DDL for the index matching the `$ieq` / `$nieq` predicate.
 *
 * SQLite compares with `COLLATE NOCASE`, so its tree is
 * `ON "<table>" ("<col>" COLLATE NOCASE)` — the only index that form can use.
 * PostgreSQL compares with `lower(col)`, so its tree is `(lower("<col>"))`.
 *
 * The index name defaults to `<table>_<column>_nocase` on SQLite and
 * `<table>_<column>_lower` on PostgreSQL. PostgreSQL callers pass a
 * `pgSafeIndexName`-truncated name because NAMEDATALEN=63 silently truncates
 * anything longer. Identifiers are validated before interpolation, so a schema
 * field can never inject DDL.
 */
export function buildCaseInsensitiveIndexDdl(options: {
  dialect: CaseInsensitiveIndexDialect;
  tableName: string;
  columnName: string;
  indexName?: string;
}): string {
  const table = assertSafeSqlIdentifier(options.tableName, "table");
  const column = assertSafeSqlIdentifier(options.columnName, "column");
  const isSqlite = options.dialect === "sqlite";
  const index = options.indexName
    ? assertSafeSqlIdentifier(options.indexName, "index")
    : `${table}_${column}_${isSqlite ? "nocase" : "lower"}`;
  if (isSqlite) {
    return `CREATE INDEX IF NOT EXISTS "${index}" ON "${table}" ("${column}" COLLATE NOCASE)`;
  }
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index}" ON "${table}" (lower("${column}"))`;
}

/**
 * DDL for the `pg_trgm` GIN tree that makes `ILIKE '%term%'` (the compiled
 * `$contains` / `$nicontains` predicate) indexable.
 *
 * Availability: the system schema creates `pg_trgm` at boot
 * (`CREATE EXTENSION IF NOT EXISTS "pg_trgm"` in `system-schema-spec.ts`), the
 * same extension the media filename trigram indexes rely on. Callers still wrap
 * the statement in their best-effort guard — a server that forbids extensions
 * loses the optional index, not the table.
 *
 * The default name is `<table>_<column>_trgm`; callers pass a
 * `pgSafeIndexName`-truncated name for the same NAMEDATALEN reason as above.
 */
export function buildTrigramIndexDdl(options: {
  tableName: string;
  columnName: string;
  indexName?: string;
}): string {
  const table = assertSafeSqlIdentifier(options.tableName, "table");
  const column = assertSafeSqlIdentifier(options.columnName, "column");
  const index = options.indexName
    ? assertSafeSqlIdentifier(options.indexName, "index")
    : `${table}_${column}_trgm`;
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index}" ON "${table}" USING gin ("${column}" gin_trgm_ops)`;
}

/**
 * Base columns every collection table carries — never field materializations.
 * The wire plane's JSON generator needs the complement of this set to know which
 * physical columns hold *field* values (see `getMaterializedFieldColumns`).
 */
const COLLECTION_SYSTEM_COLUMNS: ReadonlySet<string> = new Set([
  "_id",
  "tenantId",
  "status",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "createdAt",
  "updatedAt",
  "data",
  "collection",
  "slug",
  "locale",
  "publishedAt",
]);

/**
 * Physical columns that hold materialized *field* values for a collection table
 * (table definition minus the system columns).
 *
 * The row-store hybrid keeps materialized fields in real columns and the `data`
 * blob only for dynamic fields — so any reader that builds its payload from the
 * blob alone (the Direct-to-Wire point stream) silently drops them. This is the
 * shared list those readers must merge back, in table-definition order.
 */
export function getMaterializedFieldColumns(table: any): string[] {
  if (!table) return [];
  return Object.keys(getTableColumns(table)).filter((name) => !COLLECTION_SYSTEM_COLUMNS.has(name));
}

/**
 * Escape LIKE wildcards in user input so `%`, `_` and `\` are matched
 * literally. Callers MUST pair the result with `ESCAPE '\'` (bound as a
 * parameter — never inlined, see `$regex` below) on every LIKE expression.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * ESCAPE character for every LIKE built here. Bound as a parameter, never
 * inlined: on MySQL/MariaDB a backslash inside a string literal is itself an
 * escape, so `ESCAPE '\'` written as SQL text is a syntax error there (fine on
 * SQLite/Postgres).
 */
const LIKE_ESCAPE_CHAR = "\\";

/**
 * Translate a Mongo-style `$regex` value (anchors included) into a SQL LIKE
 * pattern. Regex-escaped literals (e.g. `\.` from an email domain) are
 * unescaped first — otherwise the backslash would be LIKE-escaped as a literal
 * character and the search would never match.
 */
export function regexValueToLikePattern(rawValue: unknown): string {
  const raw = String(rawValue ?? "");
  const anchorStart = raw.startsWith("^");
  const anchorEnd = raw.endsWith("$");
  const core = anchorStart ? raw.slice(1) : raw;
  const noTrailing = anchorEnd ? core.slice(0, -1) : core;
  const unescaped = noTrailing.replace(/\\([.*+?^${}()|[\]\\-])/g, "$1");
  const escaped = escapeLikePattern(unescaped);
  return `${anchorStart ? "" : "%"}${escaped}${anchorEnd ? "" : "%"}`;
}

// 🚀 CENTRALIZED TABLE ALIASES: Shared across all SQL adapters.
export const SQL_TABLE_ALIASES: Record<string, string> = {
  media: "mediaItems",
  MediaItem: "mediaItems",
  mediaItems: "mediaItems",
  media_items: "mediaItems",
  contentNodes: "contentNodes",
  content_nodes: "contentNodes",
  preferences: "systemPreferences",
  system_preferences: "systemPreferences",
  system_settings: "systemPreferences",
  systemPreferences: "systemPreferences",
  tokens: "authTokens",
  auth_tokens: "authTokens",
  authTokens: "authTokens",
  api_keys: "authApiKeys",
  auth_api_keys: "authApiKeys",
  authApiKeys: "authApiKeys",
  sessions: "authSessions",
  auth_sessions: "authSessions",
  authSessions: "authSessions",
  users: "authUsers",
  auth_users: "authUsers",
  authUsers: "authUsers",
  system_users: "authUsers",
  content_drafts: "contentDrafts",
  contentDrafts: "contentDrafts",
  content_revisions: "contentRevisions",
  contentRevisions: "contentRevisions",
  content_relations: "contentRelations",
  contentRelations: "contentRelations",
  system_content_structure: "contentNodes",
  systemContentStructure: "contentNodes",
  roles: "roles",
  system_roles: "roles",
  auth_roles: "roles",
  authRoles: "roles",
  themes: "themes",
  system_themes: "themes",
  system_theme: "themes",
  widgets: "widgets",
  system_widgets: "widgets",
  audit_logs: "auditLogs",
  auditLogs: "auditLogs",
  system_audit_logs: "auditLogs",
  website_tokens: "websiteTokens",
  websiteTokens: "websiteTokens",
  WebsiteToken: "websiteTokens",
  system_website_tokens: "websiteTokens",
  plugin_pagespeed_results: "pluginPagespeedResults",
  pluginPagespeedResults: "pluginPagespeedResults",
  plugin_states: "pluginStates",
  pluginStates: "pluginStates",
  plugin_migrations: "pluginMigrations",
  pluginMigrations: "pluginMigrations",
  plugin_storage: "pluginStorage",
  pluginStorage: "pluginStorage",
  tenants: "tenants",
  system_tenants: "tenants",
  Tenant: "tenants",
  "404_logs": "fourOhFourLogs",
  fourOhFourLogs: "fourOhFourLogs",
  workflow_definitions: "workflowDefinitions",
  workflowDefinitions: "workflowDefinitions",
  workflow_instances: "workflowInstances",
  workflowInstances: "workflowInstances",
  // Messaging backbone: ONE system table (inbox/notifications).
  messages: "messages",
  redirects_mv: "redirectsMV",
  redirectsMV: "redirectsMV",
  svelty_jobs: "sveltyJobs",
  sveltyJobs: "sveltyJobs",
  svelty_outbox: "sveltyOutbox",
  sveltyOutbox: "sveltyOutbox",
  system_virtual_folders: "systemVirtualFolders",
  systemVirtualFolders: "systemVirtualFolders",
};

const SYSTEM_COLLECTIONS = new Set([
  ...Object.keys(SQL_TABLE_ALIASES),
  "audit_logs",
  "auditLogs",
  "plugin_migrations",
  "pluginMigrations",
  "plugin_states",
  "pluginStates",
  "media_items",
  "mediaItems",
  "content_nodes",
  "contentNodes",
  "content_relations",
  "contentRelations",
  "system_preferences",
  "systemPreferences",
  "system_virtual_folders",
  "systemVirtualFolders",
  "workflow_definitions",
  "workflowDefinitions",
  "workflow_instances",
  "workflowInstances",
  "svelty_outbox",
  "sveltyOutbox",
  "plugin_storage",
  "pluginStorage",
]);

const SYSTEM_NAME_MAP = new Map<string, string>();
for (const [key, val] of Object.entries(SQL_TABLE_ALIASES)) {
  SYSTEM_NAME_MAP.set(key, val);
  SYSTEM_NAME_MAP.set(val, val);
}

// 🚀 PERFECT STORM: Comprehensive Physical Selection Map
export const SYSTEM_LITERAL_COLUMNS: Record<string, string[]> = {
  contentNodes: [
    "_id",
    "path",
    "nodeType",
    "status",
    "parentId",
    "tenantId",
    "createdAt",
    "updatedAt",
    "isDeleted",
    "data",
    "position",
    "source",
    "isPublished",
    "publishedAt",
    "name",
    "slug",
    "icon",
    "description",
    "collectionDef",
    "translations",
  ],
  authUsers: [
    "_id",
    "email",
    "username",
    "password",
    "emailVerified",
    "blocked",
    "firstName",
    "lastName",
    "avatar",
    "roleIds",
    "role",
    "isAdmin",
    "isRegistered",
    "is2FAEnabled",
    "twoFactorPending",
    "totpSecret",
    "backupCodes",
    "last2FAVerification",
    "authenticators",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  authSessions: [
    "_id",
    "user_id",
    "expires",
    "tenantId",
    "userAgent",
    "deviceId",
    "ipAddress",
    "createdAt",
    "updatedAt",
  ],
  authTokens: [
    "_id",
    "user_id",
    "email",
    "token",
    "type",
    "expires",
    "consumed",
    "blocked",
    "role",
    "username",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  roles: [
    "_id",
    "name",
    "description",
    "permissions",
    "isAdmin",
    "icon",
    "color",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  contentDrafts: [
    "_id",
    "contentId",
    "collectionId",
    "data",
    "version",
    "status",
    "authorId",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  contentRevisions: [
    "_id",
    "contentId",
    "data",
    "version",
    "commitMessage",
    "authorId",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  contentRelations: [
    "_id",
    "tenantId",
    "sourceCollection",
    "sourceId",
    "fieldName",
    "targetCollection",
    "targetId",
    "sortOrder",
    "metadata",
    "createdAt",
    "updatedAt",
  ],
  themes: [
    "_id",
    "name",
    "path",
    "isActive",
    "isDefault",
    "config",
    "previewImage",
    "customCss",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  widgets: [
    "_id",
    "name",
    "isActive",
    "instances",
    "dependencies",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  mediaItems: [
    "_id",
    "filename",
    "originalFilename",
    "hash",
    "path",
    "size",
    "mimeType",
    "folderId",
    "originalId",
    "thumbnails",
    "metadata",
    "access",
    "createdBy",
    "updatedBy",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  systemVirtualFolders: [
    "_id",
    "name",
    "path",
    "parentId",
    "icon",
    "position",
    "type",
    "metadata",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  systemPreferences: [
    "_id",
    "key",
    "value",
    "scope",
    "userId",
    "visibility",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  sveltyJobs: [
    "_id",
    "taskType",
    "payload",
    "status",
    "attempts",
    "maxAttempts",
    "nextRunAt",
    "lastError",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  sveltyOutbox: [
    "_id",
    "tenantId",
    "eventType",
    "aggregateType",
    "aggregateId",
    "payload",
    "status",
    "createdAt",
    "deliveredAt",
    "attempts",
    "lastError",
    "updatedAt",
  ],
  websiteTokens: [
    "_id",
    "name",
    "token",
    "permissions",
    "expiresAt",
    "createdBy",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  authApiKeys: [
    "_id",
    "name",
    "hash",
    "prefix",
    "userId",
    "scopes",
    "permissions",
    "revoked",
    "usageCount",
    "lastUsedAt",
    "lastUsedIp",
    "expiresAt",
    "tenantId",
    "createdAt",
    "updatedAt",
  ],
  pluginPagespeedResults: [
    "_id",
    "entryId",
    "collectionId",
    "tenantId",
    "language",
    "device",
    "url",
    "performanceScore",
    "fetchedAt",
    "createdAt",
    "updatedAt",
  ],
  pluginStates: [
    "_id",
    "pluginId",
    "tenantId",
    "enabled",
    "settings",
    "updatedBy",
    "createdAt",
    "updatedAt",
  ],
  pluginMigrations: [
    "_id",
    "pluginId",
    "migrationId",
    "version",
    "tenantId",
    "appliedAt",
    "createdAt",
    "updatedAt",
  ],
  pluginStorage: ["_id", "plugin", "collectionName", "tenantId", "data", "createdAt", "updatedAt"],
  tenants: [
    "_id",
    "name",
    "ownerId",
    "status",
    "plan",
    "quota",
    "usage",
    "settings",
    "createdAt",
    "updatedAt",
  ],
  auditLogs: [
    "_id",
    "action",
    "actorEmail",
    "actorId",
    "actorRole",
    "correlationId",
    "details",
    "errorDetails",
    "eventType",
    "ipAddress",
    "result",
    "sessionId",
    "severity",
    "targetId",
    "targetType",
    "timestamp",
    "userAgent",
    "tenantId",
    "createdAt",
    "updatedAt",
    // Chain columns: without them in the projection, `findMany` returns rows
    // with no previousHash/chainHash and verification can never succeed.
    "previousHash",
    "chainHash",
    // Chain scope (`tenantId ?? "__global__"`) — the fork-guard index key.
    "chainScope",
  ],
  fourOhFourLogs: [
    "_id",
    "path",
    "tenantId",
    "hits",
    "lastHit",
    "metadata",
    "createdAt",
    "updatedAt",
  ],
  workflowDefinitions: [
    "_id",
    "tenantId",
    "collectionId",
    "name",
    "description",
    "states",
    "transitions",
    "createdAt",
    "updatedAt",
  ],
  workflow_definitions: [
    "_id",
    "tenantId",
    "collectionId",
    "name",
    "description",
    "gatePublication",
    "states",
    "transitions",
    "createdAt",
    "updatedAt",
  ],
  workflowInstances: [
    "_id",
    "tenantId",
    "entryId",
    "collectionId",
    "currentState",
    "assigneeId",
    "history",
    "createdAt",
    "updatedAt",
  ],
  workflow_instances: [
    "_id",
    "tenantId",
    "entryId",
    "collectionId",
    "currentState",
    "assigneeId",
    "history",
    "createdAt",
    "updatedAt",
  ],
  redirectsMV: [
    "_id",
    "tenantId",
    "source",
    "target",
    "type",
    "isRegex",
    "active",
    "metadata",
    "createdAt",
    "updatedAt",
  ],
};

const FIXED_COLUMNS = new Set([
  "_id",
  "id",
  "path",
  "nodeType",
  "status",
  "parentId",
  "tenantId",
  "createdAt",
  "updatedAt",
  "publishDate",
  "isDeleted",
  "data",
  "position",
  "source",
  "isPublished",
  "publishedAt",
  "name",
  "slug",
  "icon",
  "description",
  "collectionDef",
]);

const _isSysCache = new Map<string, boolean>();
const _resolveSysNameCache = new Map<string, string>();

export function isSystemTable(collection: string): boolean {
  if (typeof collection !== "string") return false;
  const cached = _isSysCache.get(collection);
  if (cached !== undefined) return cached;
  const cleanName = collection.startsWith("collection_") ? collection.slice(11) : collection;
  const res = SYSTEM_COLLECTIONS.has(cleanName) || SYSTEM_COLLECTIONS.has(collection);
  if (_isSysCache.size < 512) _isSysCache.set(collection, res);
  return res;
}

export function resolveSystemTableName(collection: string): string {
  if (typeof collection !== "string") return "";
  const cached = _resolveSysNameCache.get(collection);
  if (cached !== undefined) return cached;
  const cleanName = collection.startsWith("collection_") ? collection.slice(11) : collection;
  const res = SYSTEM_NAME_MAP.get(cleanName) || SYSTEM_NAME_MAP.get(collection) || collection;
  if (_resolveSysNameCache.size < 512) _resolveSysNameCache.set(collection, res);
  return res;
}

function hasAnyProperty(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  for (const _ in obj) {
    if (obj) return true;
  }
  return false;
}

export function getColumnHelper(
  table: any,
  name: string,
  tableColumnsCache: Map<any, Record<string, Column>>,
  lastRef: { table: any; cols: Record<string, Column> | null },
  forcePhysical = false,
): Column | undefined {
  if (!table) return undefined;

  let cols = table === lastRef.table ? lastRef.cols : tableColumnsCache.get(table);

  if (!cols) {
    try {
      const resolvedCols = getTableColumns(table);
      if (resolvedCols && hasAnyProperty(resolvedCols)) {
        cols = resolvedCols as any;
        tableColumnsCache.set(table, cols!);
      }
    } catch (error) {
      logger.debug("[drizzle-sql-helpers] suppressed error", error);
    }
  }

  if (cols && Object.hasOwn(cols, name)) {
    lastRef.table = table;
    lastRef.cols = cols;
    return cols[name];
  }

  // 🛡️ PROTO-GUARD: `table[name]` must not resolve inherited properties
  // (`constructor`, `__proto__`, `toString`, …) as columns.
  if (Object.hasOwn(table, name)) return table[name];

  if (forcePhysical && FIXED_COLUMNS.has(name)) {
    // Guard: only allow safe identifiers in raw SQL (defense-in-depth beyond FIXED_COLUMNS)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return undefined;
    }
    return sql.raw(`"${name}"`) as any;
  }

  return undefined;
}

/**
 * Coerce filter values for date/timestamp columns to real Date objects.
 * Drizzle's timestamp column modes call `value.getTime()` / `value.toISOString()`
 * in their driver mapping with no type guard, so ISO strings (keyset cursors)
 * and epoch numbers (API filters) would throw. Only applies to real
 * date/timestamp columns — JSON-field comparisons keep dialect-text semantics.
 *
 * Detection reads BOTH the public getters (sqlite-core) and `column.config`
 * (mysql-core hides dataType/columnType from the public surface) and accepts
 * both ISO-8601 and MariaDB space-separated datetime strings.
 */
const _isDateColCache = new WeakMap<object, boolean>();

export function coerceDateColumnValue(col: any, val: unknown): unknown {
  if (!col) return val;
  let isDateCol = typeof col === "object" ? _isDateColCache.get(col) : undefined;
  if (isDateCol === undefined) {
    const cfg = col?.config ?? {};
    isDateCol =
      col?.dataType === "date" ||
      (typeof col?.columnType === "string" && /(Timestamp|DateTime|Date)$/.test(col.columnType)) ||
      cfg?.dataType === "date" ||
      (typeof cfg?.columnType === "string" && /(Timestamp|DateTime|Date)$/.test(cfg.columnType));
    if (typeof col === "object") {
      _isDateColCache.set(col, isDateCol);
    }
  }
  if (!isDateCol) return val;
  if (Array.isArray(val)) {
    return val.map((v) => coerceDateColumnValue(col, v));
  }
  if (typeof val === "string" && val.length > 5) {
    // ISO-8601 ("…T…Z") and MariaDB datetime ("YYYY-MM-DD HH:mm:ss") shapes
    const normalized = val.includes("T") ? val : val.replace(" ", "T");
    const ts = Date.parse(normalized);
    if (!Number.isNaN(ts)) return new Date(ts);
  } else if (typeof val === "number" && val > 0) {
    return new Date(val);
  }
  return val;
}

// Fused parse + map for mapQuery: builds SQL conditions directly from user query
// without allocating QueryIR / LogicalGroup / QueryCondition objects or their arrays.
// This is the highest-ROI hot-path optimization for filtered find/findMany.
// Uses for...in (zero allocation) instead of Object.entries.
// Exact semantics preserved (including root $and grouping, nested non-$ as $eq, date handling).

/**
 * Dialect hint for the case-insensitive filter forms. `undefined` means "engine
 * unknown" (the shared default) and keeps the `lower()`-on-both-sides predicate
 * — the only form that is provably case-insensitive on every engine, including a
 * `_bin` collation or SQLite with the `case_sensitive_like` pragma.
 *
 * Callers pass `SqlDialect["id"]`, so this module still contains no class-level
 * dialect branching — it stays a set of pure functions.
 */
export type CaseInsensitiveFilterDialect = "sqlite" | "mariadb" | "postgresql";

const _isTextColCache = new WeakMap<object, boolean>();

/**
 * Whether a resolved column stores text.
 *
 * Only text comparisons have a provably equivalent cheap form. On a numeric
 * column, `col = ?` applies NUMERIC affinity to the bound value, so `'5.0'`
 * would start matching stored `5` — while `lower(col) = lower(?)` is a text
 * comparison that never did. sqlite-core/pg-core expose `dataType` directly;
 * mysql-core keeps it on `config` (same shape as `coerceDateColumnValue`).
 */
function isTextColumn(col: unknown): boolean {
  if (!col || typeof col !== "object") return false;
  let isText = _isTextColCache.get(col);
  if (isText === undefined) {
    const record = col as { dataType?: unknown; config?: { dataType?: unknown } };
    isText = record.dataType === "string" || record.config?.dataType === "string";
    _isTextColCache.set(col, isText);
  }
  return isText;
}

/**
 * Case-insensitive equality / inequality in the cheapest form that is provably
 * equivalent to `lower(col) = lower(?)`:
 *
 * - **SQLite** — `col = ? COLLATE NOCASE`. NOCASE folds ASCII exactly like the
 *   built-in `lower()` (both are ASCII-only without ICU), so non-ASCII text is
 *   still compared byte-for-byte. The `COLLATE NOCASE` tree from
 *   `buildCaseInsensitiveIndexDdl` serves it.
 * - **MariaDB** — `col = ?`. The collection tables are created without a
 *   COLLATE clause, so the column inherits the server's default utf8mb4
 *   collation (`utf8mb4_general_ci` / `utf8mb4_uca1400_ai_ci`, both
 *   case-insensitive). An explicit COLLATE here would defeat the btree, which
 *   is the point of the plain comparison. The bound value must be a string:
 *   MariaDB compares a string column against a number numerically, so `'05'`
 *   would start matching `5` where the `lower()` form never did.
 * - **PostgreSQL / unknown** — keep `lower(col) = lower(?)`: PostgreSQL's
 *   `lower()` is locale-aware, so it is the only provable form there, and it is
 *   already served by the `lower(col)` btree.
 */
function caseInsensitiveComparison(
  col: unknown,
  value: unknown,
  negate: boolean,
  dialect?: CaseInsensitiveFilterDialect,
): SQL {
  if (isTextColumn(col)) {
    if (dialect === "sqlite") {
      // TEXT affinity applies to the bound parameter, so a numeric value is
      // compared as text exactly like the `lower()` form did.
      return negate
        ? sql`${col} <> ${value} COLLATE NOCASE`
        : sql`${col} = ${value} COLLATE NOCASE`;
    }
    if (dialect === "mariadb" && typeof value === "string") {
      return negate ? sql`${col} <> ${value}` : sql`${col} = ${value}`;
    }
  }
  return negate ? sql`lower(${col}) <> lower(${value})` : sql`lower(${col}) = lower(${value})`;
}

/**
 * Case-insensitive substring match in the cheapest form per engine, with the
 * LIKE wildcards in `pattern` already escaped by the caller:
 *
 * - **PostgreSQL** — `col ILIKE ?`. PostgreSQL implements ILIKE by lowering
 *   both operands and running LIKE, i.e. the exact predicate the old shape
 *   spelled out — and ILIKE is the form a `pg_trgm` GIN index can serve.
 * - **SQLite** — `col LIKE ?`. SQLite's LIKE is case-insensitive by default
 *   (`case_sensitive_like` is OFF; this codebase never enables it) with the
 *   same ASCII-only folding as `lower()`.
 * - **MariaDB** — `col LIKE ?`. LIKE inherits the column's CI collation, so the
 *   comparison is case-insensitive without adding an explicit COLLATE (which
 *   would also make the equality sibling's btree unusable).
 * - **unknown** — keep `lower(col) LIKE lower(?)`.
 */
function caseInsensitiveLike(
  col: unknown,
  pattern: string,
  negate: boolean,
  dialect?: CaseInsensitiveFilterDialect,
): SQL {
  if (dialect === "postgresql") {
    return negate
      ? sql`${col} NOT ILIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`
      : sql`${col} ILIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`;
  }
  if (dialect === "sqlite" || dialect === "mariadb") {
    return negate
      ? sql`${col} NOT LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`
      : sql`${col} LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`;
  }
  return negate
    ? sql`lower(${col}) NOT LIKE lower(${pattern}) ESCAPE ${LIKE_ESCAPE_CHAR}`
    : sql`lower(${col}) LIKE lower(${pattern}) ESCAPE ${LIKE_ESCAPE_CHAR}`;
}

function addSingleCondition(
  conditions: SQL[],
  table: any,
  field: string,
  operator: string,
  value: any,
  getColumn: (table: any, name: string) => Column | undefined,
  getJsonField: (field: string) => SQL,
  operators?: Record<string, unknown>,
  coerceJsonValue?: (val: unknown) => unknown,
  getJsonEquals?: (field: string, value: unknown) => SQL | null,
  getJsonCompare?: (
    field: string,
    value: unknown,
    op: "$gt" | "$gte" | "$lt" | "$lte",
  ) => SQL | null,
  dialect?: CaseInsensitiveFilterDialect,
) {
  let col = getColumn(table, field);
  let isJsonField = false;
  if (!col) {
    const dataCol = getColumn(table, "data");
    if (dataCol) {
      col = getJsonField(field) as any;
      isJsonField = true;
    }
  }
  if (!col) return;

  let val = value;
  // JSON-extract columns render scalars dialect-specifically (MariaDB text
  // "true" vs SQLite typed 1/0 vs Postgres text `->>`). Adapters coerce the
  // bound value so e.g. `enabled: true` actually matches JSON-stored booleans.
  if (isJsonField && coerceJsonValue) {
    val = Array.isArray(val) ? val.map(coerceJsonValue) : coerceJsonValue(val);
  }
  if (val !== null && typeof val === "object" && typeof (val as any).getTime === "function") {
    val = safeDate(val);
  } else if (Array.isArray(val)) {
    val = val.map((v) =>
      v !== null && typeof v === "object" && typeof (v as any).getTime === "function"
        ? safeDate(v)
        : v,
    );
  }
  if (!col) return;
  // Date/timestamp columns need real Date objects for the driver mapping
  // (Drizzle timestamp modes call value.getTime() with no type guard).
  // Keyset cursors and API filters pass ISO strings / epoch numbers — coerce
  // them here or every comparison against a *At/*Date column throws.
  val = coerceDateColumnValue(col, val);

  switch (operator) {
    case "$eq": {
      if (val === null) {
        conditions.push(isNull(col));
        break;
      }
      // 🌐 DIALECT POTENTIAL: an index-eligible equality form for a dynamic field
      // (PostgreSQL containment `data @> {"field": value}` against a GIN index)
      // replaces the text-extraction comparison, which cannot use an index at all.
      // Uses the RAW value: the coerced one is dialect-specific text (PostgreSQL
      // renders `data->>` as text) and would break JSON type fidelity.
      const indexed = isJsonField ? getJsonEquals?.(field, value) : null;
      conditions.push(indexed ?? eq(col, val));
      break;
    }
    case "$ne":
      conditions.push(ne(col, val));
      break;
    case "$gt":
    case "$gte":
    case "$lt":
    case "$lte": {
      // 🌐 DIALECT POTENTIAL: on engines that render extracted JSON as TEXT
      // (PostgreSQL `->>`), a range comparison against a numeric filter is
      // LEXICOGRAPHIC — `views >= 4` missed stored `16`/`32` because `'16' < '4'`.
      // PostgreSQL can compare the JSON value itself (`data->'views' >= '4'::jsonb`),
      // which is numeric and cannot raise a cast error on non-numeric data.
      const compared = isJsonField
        ? getJsonCompare?.(field, value, operator as "$gt" | "$gte" | "$lt" | "$lte")
        : null;
      if (compared) {
        conditions.push(compared);
        break;
      }
      if (operator === "$gt") conditions.push(gt(col, val));
      else if (operator === "$gte") conditions.push(gte(col, val));
      else if (operator === "$lt") conditions.push(lt(col, val));
      else conditions.push(lte(col, val));
      break;
    }
    case "$in": {
      const list = Array.isArray(val) ? val : [val];
      // Same index-eligibility rule as `$eq`: one containment probe per scalar
      // value becomes a BitmapOr over the GIN index. A long list would balloon the
      // statement, so it falls back to the extraction comparison.
      const rawList = Array.isArray(value) ? value : [value];
      const probes =
        isJsonField && getJsonEquals && list.length <= 32
          ? rawList.map((v) => getJsonEquals(field, v))
          : null;
      if (probes?.every((p): p is SQL => p !== null)) {
        const combined = or(...probes);
        if (combined) {
          conditions.push(combined);
          break;
        }
      }
      conditions.push(inArray(col, list));
      break;
    }
    case "$nin": {
      const list = Array.isArray(val) ? val : [val];
      // `$nin: []` matches every row — emitting `NOT IN ()` is invalid SQL.
      if (list.length === 0) break;
      conditions.push(notInArray(col, list));
      break;
    }
    case "$regex": {
      // Mongo-style regex → SQL LIKE. Escape LIKE wildcards so user input
      // (e.g. "a.b" or "%" in search boxes) is matched literally.
      // The ESCAPE char is BOUND as a parameter, never inlined: on MySQL/MariaDB
      // a backslash inside a string literal is itself an escape, so `ESCAPE '\\'`
      // written as SQL text is a syntax error there (fine on SQLite/Postgres).
      const pattern = regexValueToLikePattern(val);
      const caseInsensitive = String(operators?.["$options"] ?? "")
        .toLowerCase()
        .includes("i");
      // Case-sensitive LIKE is unchanged everywhere. The `i` option compiles to
      // the dialect's cheap case-insensitive form (PostgreSQL ILIKE, SQLite and
      // MariaDB rely on their default CI comparison) with `lower()` kept for an
      // unknown engine.
      conditions.push(
        caseInsensitive
          ? caseInsensitiveLike(col, pattern, false, dialect)
          : sql`${col} LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`,
      );
      break;
    }
    case "$contains": {
      // Case-insensitive substring match — the same semantics Mongo's
      // `MONGO_OP_MAP.$contains` (escaped `$regex` with the `i` flag) has, so
      // `filter[field][contains]=x` behaves identically on every engine.
      // The LIKE wildcards in the searched-for term are escaped: a user typing
      // "100%" must match that text, not "100" followed by anything.
      const pattern = `%${escapeLikePattern(String(val ?? ""))}%`;
      conditions.push(caseInsensitiveLike(col, pattern, false, dialect));
      break;
    }
    case "$ieq": {
      // Case-insensitive equality. Mirrors `documentMatches` and Mongo's
      // anchored `/^…$/i` regex so the same `_ieq` filter returns the same rows
      // on SQL, Mongo and the in-memory (inverse-relation) path.
      if (val === null) {
        conditions.push(isNull(col));
        break;
      }
      conditions.push(caseInsensitiveComparison(col, val, false, dialect));
      break;
    }
    case "$nieq": {
      // Case-insensitive inequality (the negation of `$ieq`).
      conditions.push(caseInsensitiveComparison(col, val, true, dialect));
      break;
    }
    case "$nicontains": {
      // Negated case-insensitive substring. LIKE wildcards are escaped exactly
      // as in `$contains`; only the comparison is inverted.
      const pattern = `%${escapeLikePattern(String(val ?? ""))}%`;
      conditions.push(caseInsensitiveLike(col, pattern, true, dialect));
      break;
    }
    case "$options":
      // Paired with $regex above (Mongo syntax); no standalone SQL meaning.
      break;
    default:
      conditions.push(eq(col, val));
      break;
  }
}

function addFilterConds(
  out: SQL[],
  table: any,
  q: any,
  getColumn: (table: any, name: string) => Column | undefined,
  getJsonField: (field: string) => SQL,
  coerceJsonValue?: (val: unknown) => unknown,
  getJsonEquals?: (field: string, value: unknown) => SQL | null,
  getJsonCompare?: (
    field: string,
    value: unknown,
    op: "$gt" | "$gte" | "$lt" | "$lte",
  ) => SQL | null,
  dialect?: CaseInsensitiveFilterDialect,
) {
  if (!q || typeof q !== "object") return;
  for (const key in q) {
    if (!Object.prototype.hasOwnProperty.call(q, key)) continue;
    const value = q[key];
    if (key === "$or" && Array.isArray(value)) {
      const subs: SQL[] = [];
      for (const sub of value) {
        const sc: SQL[] = [];
        addFilterConds(
          sc,
          table,
          sub,
          getColumn,
          getJsonField,
          coerceJsonValue,
          getJsonEquals,
          getJsonCompare,
          dialect,
        );
        if (sc.length > 0) {
          const s = sc.length === 1 ? sc[0] : and(...sc);
          if (s) subs.push(s);
        }
      }
      if (subs.length > 0) {
        const s = subs.length === 1 ? subs[0] : or(...subs);
        if (s) out.push(s);
      }
    } else if (key === "$and" && Array.isArray(value)) {
      const subs: SQL[] = [];
      for (const sub of value) {
        addFilterConds(
          subs,
          table,
          sub,
          getColumn,
          getJsonField,
          coerceJsonValue,
          getJsonEquals,
          getJsonCompare,
          dialect,
        );
      }
      if (subs.length > 0) {
        const s = subs.length === 1 ? subs[0] : and(...subs);
        if (s) out.push(s);
      }
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      let handled = false;
      for (const subKey in value) {
        if (!Object.prototype.hasOwnProperty.call(value, subKey)) continue;
        const subValue = value[subKey];
        if (subKey.startsWith("$")) {
          addSingleCondition(
            out,
            table,
            key,
            subKey,
            subValue,
            getColumn,
            getJsonField,
            value,
            coerceJsonValue,
            getJsonEquals,
            getJsonCompare,
            dialect,
          );
          handled = true;
        } else {
          const canonical = PORTABLE_OPERATOR_TO_MONGO[subKey];
          if (canonical) {
            addSingleCondition(
              out,
              table,
              key,
              canonical,
              subValue,
              getColumn,
              getJsonField,
              value,
              coerceJsonValue,
              getJsonEquals,
              getJsonCompare,
              dialect,
            );
            handled = true;
            continue;
          }
          addSingleCondition(
            out,
            table,
            key,
            "$eq",
            value,
            getColumn,
            getJsonField,
            undefined,
            coerceJsonValue,
            getJsonEquals,
            getJsonCompare,
            dialect,
          );
          handled = true;
          break;
        }
      }
      if (!handled) {
        addSingleCondition(
          out,
          table,
          key,
          "$eq",
          value,
          getColumn,
          getJsonField,
          undefined,
          coerceJsonValue,
          getJsonEquals,
          getJsonCompare,
          dialect,
        );
      }
    } else {
      addSingleCondition(
        out,
        table,
        key,
        "$eq",
        value,
        getColumn,
        getJsonField,
        undefined,
        coerceJsonValue,
        getJsonEquals,
        getJsonCompare,
        dialect,
      );
    }
  }
}

export function mapQuery(
  table: any,
  query: any,
  options: any = {},
  getColumn: (table: any, name: string) => Column | undefined,
  getJsonField: (field: string) => SQL,
  coerceJsonValue?: (val: unknown) => unknown,
  getJsonEquals?: (field: string, value: unknown) => SQL | null,
  getJsonCompare?: (
    field: string,
    value: unknown,
    op: "$gt" | "$gte" | "$lt" | "$lte",
  ) => SQL | null,
  dialect?: CaseInsensitiveFilterDialect,
): SQL | undefined {
  if (query && query._id && (typeof query._id === "string" || typeof query._id === "number")) {
    // Zero-allocation fast-path guard: count keys without allocating Object.keys array.
    // Tiny micro-win; V8/Bun still optimize the original for 1-element cases, but this matches the "allocation floor" goal.
    let keyCount = 0;
    for (const k in query) {
      if (Object.prototype.hasOwnProperty.call(query, k)) {
        keyCount++;
        if (keyCount > 1) break;
      }
    }
    if (keyCount !== 1) {
      // fall through to full filter path
    } else {
      const idCol = getColumn(table, "_id") || getColumn(table, "id");
      if (idCol) {
        const conditions = [eq(idCol, query._id as any)];
        const tenantCol = getColumn(table, "tenantId");
        applyTenantFilter(conditions, tenantCol, options);
        return and(...conditions);
      }
    }
  }

  const conditions = acquireConditionsArray();
  if (query && typeof query === "object") {
    addFilterConds(
      conditions,
      table,
      query,
      getColumn,
      getJsonField,
      coerceJsonValue,
      getJsonEquals,
      getJsonCompare,
      dialect,
    );
  }

  const tenantCol = getColumn(table, "tenantId");
  applyTenantFilter(conditions, tenantCol, options);

  if (!conditions.length) return undefined;
  return and(...conditions);
}

export function applyOrderBy(
  builder: any,
  table: any,
  options: FindOptions<any>,
  getColumn: (table: any, name: string) => Column | undefined,
  getJsonField: (field: string) => SQL,
): any {
  if (options.sort) {
    const sortConditions: any[] = [];
    const normalizedSorts: { field: string; direction: "asc" | "desc" }[] = [];
    if (Array.isArray(options.sort)) {
      for (const item of options.sort) {
        if (Array.isArray(item) && item.length >= 2) {
          normalizedSorts.push({
            field: item[0],
            direction: normalizeSortDirection(item[1]),
          });
        } else if (typeof item === "object" && item !== null) {
          const keys = Object.keys(item);
          if (keys.length > 0) {
            const field = keys[0];
            normalizedSorts.push({
              field,
              direction: normalizeSortDirection((item as any)[field]),
            });
          }
        }
      }
    } else if (typeof options.sort === "object") {
      for (const field of Object.keys(options.sort)) {
        normalizedSorts.push({
          field,
          direction: normalizeSortDirection((options.sort as any)[field]),
        });
      }
    }

    for (const s of normalizedSorts) {
      let sortCol: any;
      const column = getColumn(table, s.field);
      if (column) {
        sortCol = column;
      } else {
        const dataCol = getColumn(table, "data");
        if (dataCol) {
          sortCol = getJsonField(s.field);
        }
      }

      if (sortCol) {
        if (s.direction === "asc") {
          sortConditions.push(asc(sortCol));
        } else {
          sortConditions.push(desc(sortCol));
        }
      }
    }

    if (sortConditions.length > 0) {
      return builder.orderBy(...sortConditions);
    }
  }
  return builder;
}

const tableSelectionCache = new WeakMap<any, any>();

/**
 * Physical column selection for a table. When `excludeData` is true and the
 * table has a JSON `data` blob column, it is omitted from the selection — the
 * caller then skips the JSON parse + flattenDataColumn pass entirely. This is
 * the projection win: list UIs that only need _id/status/updatedAt never pay
 * for deserializing the full content payload.
 */
export function getPhysicalSelection(
  table: any,
  selectionCache: Map<string, any>,
  getColumn: (table: any, name: string, forcePhysical?: boolean) => Column | undefined,
  excludeData = false,
): any {
  let cached = tableSelectionCache.get(table);
  if (cached && !excludeData) return cached;
  if (cached && excludeData) {
    const withoutData: any = {};
    for (const k in cached) {
      if (k !== "data") withoutData[k] = cached[k];
    }
    return withoutData;
  }

  const tableName = getTableName(table);
  const lowerName = tableName.toLowerCase();

  const systemName = resolveSystemTableName(tableName);
  const isSystem = isSystemTable(tableName);

  // 🚀 ROW-STORE HYBRID: dynamic collection tables carry materialized columns
  // in their Drizzle def — select ALL def columns (the fixed base list would
  // silently drop materialized fields like title, and provisioned columns
  // like slug/collection/locale/publishedAt were never selected either).
  try {
    const columns = getTableColumns(table);
    if (columns && hasAnyProperty(columns)) {
      const selection = excludeData ? omitData(columns) : columns;
      tableSelectionCache.set(table, columns);
      return selection;
    }
  } catch (error) {
    logger.debug("[drizzle-sql-helpers] suppressed error", error);
  }

  if (isSystem) {
    const cachedSel = selectionCache.get(systemName);
    if (cachedSel) {
      tableSelectionCache.set(table, cachedSel);
      return excludeData ? omitData(cachedSel) : cachedSel;
    }
  }

  const selection: any = {};
  let columnNames: readonly string[];

  if (isSystem && SYSTEM_LITERAL_COLUMNS[systemName]) {
    columnNames = SYSTEM_LITERAL_COLUMNS[systemName];
  } else if (systemName === "contentNodes" || lowerName.includes("content_nodes")) {
    columnNames = SYSTEM_LITERAL_COLUMNS.contentNodes;
  } else {
    columnNames = excludeData
      ? ["_id", "status", "tenantId", "createdAt", "updatedAt", "isDeleted"]
      : ["_id", "data", "status", "tenantId", "createdAt", "updatedAt", "isDeleted"];
  }

  for (let i = 0; i < columnNames.length; i++) {
    const k = columnNames[i];
    const col = getColumn(table, k, true);
    if (col) {
      selection[k] = col;
    } else {
      selection[k] = sql.raw(`"${k}"`);
    }
  }

  if (isSystem) {
    selectionCache.set(systemName, selection);
  }

  tableSelectionCache.set(table, selection);
  return selection;
}

function omitData(selection: any): any {
  const out: any = {};
  for (const k in selection) {
    if (k !== "data") out[k] = selection[k];
  }
  return out;
}
