/**
 * @file src/content/types.ts
 * @description Application-level TypeScript interfaces for content modeling and runtime data
 *
 * Features:
 * - Schema/Field/Widget definitions
 * - base entity metadata
 * - revision tracking
 * - unified content node
 * - dashboard configurations
 */

import type { WidgetRecord as widgets } from "@src/widgets/types";
import type { SchemaHooks } from "./schema-hooks";
// Note: collectionSchemas may be used in the future for runtime validation

import type { ConditionExpression } from "@src/widgets/desugar-field";
import type { RolePermissions } from "@src/databases/auth/types";
import type { WidgetPlaceholder } from "@src/widgets/placeholder";
import type { ContentTypes, CollectionMap } from "./types.generated";

export type { ContentTypes, CollectionMap };

// Define core value and status types
export type FieldValue = string | number | boolean | object | null;
// Status types for collections and entries. The definition lives in `./status`
// so a runtime import of `StatusTypes` does not pull this type-only module
// (~650 LOC) into the client graph. Re-exported here for existing importers.
import type { StatusType } from "./status";
export { StatusTypes, type StatusType } from "./status";

// --- Strongly-Typed Identifiers ---
export type DatabaseId = string & { readonly __brand: "DatabaseId" };
export type ISODateString = string & { readonly __isoDate: "ISODateString" };

export interface BaseEntity {
  _id: DatabaseId;
  createdAt: ISODateString;
  deletedAt?: ISODateString; // Timestamp of deletion
  deletedBy?: string; // User who performed deletion
  isDeleted?: boolean; // Soft delete flag
  tenantId?: DatabaseId | null; // For multi-tenant support
  updatedAt: ISODateString;
}

// Collection Entry - A data record in a collection with common metadata
export interface CollectionEntry extends Record<string, unknown> {
  _id?: string;
  createdAt?: string;
  createdBy?: string;
  status?: StatusType;
  tenantId?: DatabaseId | null;
  updatedAt?: string;
  updatedBy?: string;
}

// Revision Data - A historical snapshot of a collection entry
export interface RevisionData {
  _id: string;
  collectionId: string;
  data: Record<string, unknown>;
  entryId: string;
  operation?: "create" | "update" | "delete" | "status_change";
  tenantId?: DatabaseId | null;
  timestamp: ISODateString;
  userId?: string;
  // Fix: removed index signature to prevent swallowing typos
}

export interface Translation {
  isDefault?: boolean;
  languageTag: string;
  translationName: string;
}

// --- Unified Content Node ---
// A single interface to represent both categories and collections in the content tree.
// Fix: ContentNode now extends BaseEntity to avoid duplication
export interface ContentNode extends BaseEntity {
  children?: ContentNode[];
  collectionDef?: Schema; // Only present if nodeType is 'collection'
  description?: string;
  icon?: string;
  name: string;
  nodeType: "category" | "collection" | "folder";
  order: number;
  position?: number;
  parentId?: DatabaseId;
  path?: string;
  slug?: string;
  source?: "filesystem" | "database" | "builder";
  translations: Translation[];
}

/**
 * Partial payload for GUI structure mutations (create/update/move/delete/rename).
 * Only `path` is required for delete; create/move supply additional fields.
 */
export type ContentNodeInput = {
  path: string;
  _id?: DatabaseId | string;
  name?: string;
  nodeType?: ContentNode["nodeType"];
  parentId?: DatabaseId | string;
  order?: number;
  source?: ContentNode["source"];
  icon?: string;
  description?: string;
  translations?: Translation[];
  [key: string]: unknown;
};

// --- Website Token ---
// Represents an API token for headless website access.
export interface WebsiteToken extends BaseEntity {
  createdBy: string;
  expiresAt?: ISODateString;
  name: string;
  permissions?: string[];
  token: string;
  type?: "content-api" | "admin-api";
}

// Widget field type definition
export type WidgetKeys = keyof widgets;
export type WidgetTypes = widgets[WidgetKeys];

// Widget Definition is now imported from @widgets/types
import type { WidgetDefinition } from "@widgets/types";

export interface EntryListProps {
  /** Collection schema for the current list (header icon/name, field metadata). */
  collection?: Schema | null;
  contentLanguage?: string;
  entries?: CollectionEntry[];
  pagination?: {
    currentPage: number;
    pageSize: number;
    totalItems: number;
    pagesCount: number;
  };
}

export interface FieldsProps {
  contentLanguage?: string;
  fields: FieldInstance[];
  revisions?: RevisionData[];
}

export interface WidgetLoaderProps {
  field: FieldInstance;
  loader: () => Promise<{ default: unknown }>;
  tenantId?: DatabaseId | null;
  value?: unknown;
  WidgetData?: Record<string, unknown>;
}

export interface EntryListMultiButtonProps {
  bulkEdit?: () => void;
  clone: () => void;
  create: () => void;
  delete: (permanent: boolean) => void;
  hasSelections?: boolean;
  isCollectionEmpty?: boolean;
  publish: () => void;
  schedule: (date: string, action: string) => void;
  selectedCount?: number;
  showDeleted?: boolean;
  test: () => void;
  unpublish: () => void;
}

/**
 * AUTH tab: permission and access control for a single field.
 * Stored in field.permissions. Defaults: public, no auth required, no role restrictions.
 */
export interface WidgetFieldPermissions {
  /** `hidden` is a guard like `private`; `public` is the default (no guard). */
  visibility?: "public" | "private" | "hidden";
  requiredAuth?: boolean;
  readRoles?: string[];
  writeRoles?: string[];
}

// Field Instance - An actual field using a widget with specific configuration
export interface FieldInstance {
  callback?: (args: { data: Record<string, FieldValue> }) => void;
  db_fieldName: string; // Now required (factory sets default)
  default?: FieldValue;
  display?: (args: {
    data: Record<string, FieldValue>;
    collection?: string;
    field?: FieldInstance;
    entry?: Record<string, FieldValue>;
    contentLanguage?: string;
  }) => Promise<string> | string;
  helper?: string;

  // UI properties
  icon?: string;

  // Field properties
  label: string;
  modifyRequest?: (args: {
    collection: MinimalSchema;
    field: FieldInstance;
    data: any;
    user: unknown;
    type: string;
    tenantId?: DatabaseId | null;
    collectionName?: string;
    skipValidation?: boolean;
    action?: string;
  }) => Promise<void>;
  modifyRequestBatch?: (args: {
    data: Record<string, unknown>[];
    collection: MinimalSchema;
    field: FieldInstance;
    user: unknown;
    type: string;
    tenantId?: DatabaseId | null;
    collectionName?: string;
    skipValidation?: boolean;
    action?: string;
  }) => Promise<Record<string, unknown>[]>;

  // Permissions: access control for this field (AUTH tab). Stored in widget.permissions.
  permissions?: WidgetFieldPermissions | Record<string, Record<string, boolean>>;
  required: boolean; // Now required (factory sets default)
  /** Dynamic visibility rule based on other field values. */
  showIf?: ConditionExpression;
  /** Dynamic required requirement based on other field values. */
  requiredIf?: ConditionExpression;
  translated: boolean; // Now required (factory sets default)
  type?: string; // Optional field type
  unique?: boolean;
  disableUnique?: boolean;
  tenantScopedUnique?: boolean;

  /** Maximum allowed length for string field values (default: 255). */
  maxLength?: number;

  /**
   * When true, the write pipeline stores an AES-256-GCM envelope
   * (`v2:<keyId>:iv:tag:ciphertext`; v1 stays readable) and the read pipeline decrypts
   * for authorized callers. Incompatible with `unique` / filter / sort — ciphertext is
   * non-deterministic.
   */
  encrypt?: boolean;

  /**
   * When true, omit this field from external read projections (`REST` / `GraphQL` / SDK)
   * unless read by a trusted `system` caller, while still permitting writes.
   */
  omit?: boolean;

  /**
   * Referential integrity policy for Relation fields when the referenced target entry is deleted.
   */
  onDelete?: "cascade" | "setNull" | "restrict";

  /**
   * Optional note for AI mapping and scoring. Read only while those prompts
   * are built. Collection reads and writes ignore it.
   */
  llmInstructions?: string;

  // Functions
  validate?: (value: FieldValue) => boolean | Promise<boolean>;
  /** A reference to the widget's immutable definition. */
  widget: WidgetDefinition;
  width?: number;

  /** Widget-specific properties, now strongly typed by the factory. */
  [key: string]: unknown;
}

/**
 * Enterprise "Smart Join" Field (Inverse Relationship)
 * Dynamically queries another collection based on a foreign key referencing this record.
 */
export interface JoinField {
  collection: string; // The collection to join (e.g., 'comments')
  on: string; // The field in the target collection that references this record (e.g., 'post')
  where?: Record<string, unknown>; // Additional filters
  sort?: string; // Field to sort by
  limit?: number; // Max items to fetch
}

// Field definition — discriminated union with documented fallback.
// WidgetPlaceholder and JoinField are the valid structured types.
// The index-signature fallback exists for forward-compatibility with
// future field types not yet modeled. Consumer code MUST narrow via
// type guards before accessing properties.
export type FieldDefinition = WidgetPlaceholder | JoinField | { [key: string]: unknown };

// ContentTypes is now dynamic, based on collectionSchemas

// Minimal Schema interface to break circular dependencies
export interface MinimalSchema {
  _id?: string;
  name?: ContentTypes | string;
  fields: FieldDefinition[];
  hooks?: SchemaHooks;
  instructions?: string;
  agentInstructions?: string;
  [key: string]: any;
}

/** Native collection → virtual collection enrichment (Unified Data Hub sidebar preview) */
export interface FederationEnrichment {
  /** Sidebar section label */
  label: string;
  /** Native field holding the foreign key */
  nativeField: string;
  /** Virtual collection slug to enrich from */
  virtualSlug: string;
  /** Virtual field to match against native value (default: id) */
  virtualKeyField?: string;
  /** Optional subset of virtual fields to display in preview */
  displayFields?: string[];
}

/** Context passed to a schema action's optional `run` function. */
export interface CollectionActionContext {
  collectionId: string;
  entryId: string;
  input: unknown;
  user?: unknown;
  tenantId?: DatabaseId | null;
  schema: Schema;
}

/** A declared schema action — the action's `permission` is the authorization check. */
export interface CollectionAction {
  /** Permission id required to run this action (admins bypass via `isAdmin`). */
  permission?: string;
  /** Atomic increment applied after `patch`/`run` (default amount 1). */
  increment?: { field: string; amount?: number };
  /** Static partial document merged before `run`. */
  patch?: Record<string, unknown>;
  /** Server-side resolver returning an additional partial document to merge. */
  run?: (
    context: CollectionActionContext,
  ) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;
}

// Collection Schema Definition (SINGLE DEFINITION)
export interface Schema {
  _id?: string;
  description?: string;
  fields: FieldDefinition[];
  icon?: string;
  id?: number;
  label?: string;
  links?: ContentTypes[];
  livePreview?: boolean | string;
  name?: ContentTypes | string;
  order?: number;
  path?: string;
  permissions?: RolePermissions;
  plugins?: string[]; // Enabled plugin IDs for this collection
  revision?: boolean;
  revisionLimit?: number;
  slug?: string;
  status?: StatusType;
  strict?: boolean;
  tenantId?: DatabaseId | null; // For multi-tenant support
  tenantScopedUnique?: boolean; // If true, unique schema-level indexes include tenantId
  translations?: Translation[]; // Optional translations with enhanced metadata
  displaySpec?: Record<string, unknown>; // json-render-svelte display specification
  /** If true, bulk delete operations are forbidden for this collection */
  disableBulkDelete?: boolean;
  /**
   * Schema lifecycle hooks that run on every write path.
   * - beforeValidate: normalizes/transforms data before field validation
   * - afterValidate: transforms data after validation passes
   *
   * All hooks are optional — schemas without hooks work unchanged.
   */
  hooks?: SchemaHooks;
  /**
   * Declared actions, keyed by action name. Run via
   * `POST /api/collections/:id/actions/:name` or GraphQL `runCollectionAction`.
   */
  actions?: Record<string, CollectionAction>;
  /**
   * Single-document collection. `create` forces `_id` to `singleton:<collectionId>`
   * and a second create fails with 409 `SINGLETON_EXISTS`.
   */
  singleton?: boolean;
  /**
   * Row ownership. When set, list/count/stream queries are scoped to
   * `field === user._id` (admins and system scope bypass), and point reads drop
   * non-matching rows on a copied envelope. Update, delete, and bulk delete
   * return 404 for a row the caller does not own. A caller without a user id
   * matches nothing.
   */
  ownership?: { field: string };
  /**
   * Public form sink. When `true`, `POST /api/forms/:collection` accepts
   * unauthenticated submissions for this collection. Defaults to `false` —
   * every other collection (and every system table) rejects form posts.
   */
  formEnabled?: boolean;
  /** Unified Data Hub: virtual enrichment previews in entry editor sidebar */
  federationEnrichments?: FederationEnrichment[];
  /**
   * Collection-level SEO defaults cascaded beneath entry-level SEO widget data
   * (`entry > collection > site`).
   */
  seo?: {
    titleTemplate?: string;
    defaultDescription?: string;
    defaultRobotsMeta?: string;
    defaultOgImage?: string;
    defaultTwitterCard?: "summary" | "summary_large_image";
    defaultSchemaType?: "Article" | "BlogPosting" | "NewsArticle" | "Product" | "WebPage";
    /**
     * Whether this collection's entries are advertised in `/sitemap.xml`.
     * Defaults to `true`; set `false` for internal collections (form data,
     * staging content, records with no public route).
     */
    sitemap?: boolean;
  };

  /**
   * Natural language guidance for AI agents (and human editors) working with this collection.
   * Explains business context, field relationships, and authoring guidelines.
   */
  instructions?: string;
  /** Synonym / alias for AI agent instructions */
  agentInstructions?: string;
}

export interface MinimalContentNode {
  name: string;
  nodeType: "category";
  path: string;
}

export interface Category {
  collections: string[];
  icon: string;
  id: number;
  name: string;
  order: number;
  subcategories?: Category[];
}

// Fix: typo ContentNodeOperatianType -> ContentNodeOperationType
export type ContentNodeOperationType = "create" | "delete" | "move" | "rename" | "update";

export interface ContentNodeOperation {
  node: ContentNodeInput;
  type: ContentNodeOperationType;
}

// Dashboard types
export interface WidgetSize {
  h: number; // Height in grid units
  w: number; // Width in grid units
}

export interface DashboardWidgetConfig {
  component: string; // Svelte component name
  gridPosition?: number; // Optional position in the grid layout
  icon: string; // Icon identifier (iconify icon)
  id: string; // Unique widget identifier
  label: string; // Display label for the widget
  order?: number; // Optional order for sorting
  settings: Record<string, unknown>; // Widget-specific settings
  size: WidgetSize; // Widget dimensions
}

export interface Layout {
  id: string; // Layout identifier
  name: string; // Human-readable layout name
  preferences: DashboardWidgetConfig[]; // Array of widget configurations
}

export interface SystemPreferences {
  error: string | null; // Error message if any
  loading: boolean; // Loading state
  preferences: DashboardWidgetConfig[]; // Current widget preferences
}

export interface SystemPreferencesDocument {
  _id: string; // Document ID (combination of userId and layoutId)
  createdAt: ISODateString; // Creation timestamp
  layout: Layout; // Complete layout configuration
  layoutId: string; // Layout identifier
  scope: "user" | "system" | "widget"; // Preference scope
  updatedAt: ISODateString; // Last update timestamp
  userId?: string; // Optional user ID for user-scoped preferences
}

export interface DropIndicator {
  position: number;
  show: boolean;
  targetIndex?: number; // Optional target index for drop operations
}

export interface WidgetComponent {
  component: unknown; // Svelte component
  props: Record<string, unknown>;
}

export interface WidgetMeta {
  component: string;
  defaultSize: WidgetSize;
  description?: string; // Optional widget description
  icon: string;
  id: string;
  label: string;
  name?: string; // Optional widget name
  settings?: Record<string, unknown>; // Optional default settings
}

// --- Import/Export Types ---

export interface NavigationNode {
  _id: string;
  children?: NavigationNode[];
  hasChildren?: boolean;
  icon?: string;
  lastModified?: Date;
  name: string;
  nodeType: "category" | "collection" | "folder";
  order?: number;
  parentId?: string;
  path?: string;
  status?: string;
  translations?: { languageTag: string; translationName: string }[];
}

export interface ExportMetadata {
  cms_version: string;
  environment: string;
  export_id: string;
  exported_at: string;
  exported_by: string;
}

export interface ExportOptions {
  collections?: string[]; // Specific collections to export
  format: "json" | "zip";
  groups?: string[]; // Specific settings groups to export
  includeCollections: boolean;
  includeSensitive: boolean;
  includeSettings: boolean;
  sensitivePassword?: string; // Password to encrypt sensitive data (required if includeSensitive is true)
}

export interface ImportOptions {
  dryRun: boolean;
  sensitivePassword?: string; // Password to decrypt sensitive data
  strategy: "skip" | "overwrite" | "merge";
  validateOnly: boolean;
}

export interface ExportData {
  collections?: CollectionExport[];
  encryptedSensitive?: string; // Encrypted sensitive data (AES-256)
  hasSensitiveData?: boolean; // Flag indicating presence of encrypted sensitive data
  metadata: ExportMetadata;
  settings?: Record<string, unknown>;
}

export interface CollectionExport {
  description?: string;
  documents?: Record<string, unknown>[];
  fields: unknown[];
  id: string;
  label: string;
  name: string;
  permissions?: string[];
  schema: unknown;
  settings?: Record<string, unknown>;
}

export interface ValidationResult {
  errors: ValidationError[];
  valid: boolean;
  warnings: ValidationWarning[];
}

export interface ValidationError {
  code: string;
  message: string;
  path: string;
}

export interface ValidationWarning {
  code: string;
  message: string;
  path: string;
}

export interface Conflict {
  current: unknown;
  import: unknown;
  key: string;
  recommendation: "skip" | "overwrite" | "merge";
  type: "setting" | "collection";
}

export interface ImportResult {
  conflicts: Conflict[];
  errors: ImportError[];
  imported: number;
  merged: number;
  skipped: number;
  success: boolean;
}

export interface ImportError {
  code: string;
  key: string;
  message: string;
}

// Sensitive field patterns to exclude from exports
// Moved to runtime logic in exporter if possible, but kept here for type-level reference
export const SENSITIVE_PATTERNS = [
  "PASSWORD",
  "SECRET",
  "TOKEN",
  "KEY",
  "CLIENT_SECRET",
  "PRIVATE_KEY",
  "JWT_SECRET",
  "ENCRYPTION_KEY",
  "API_KEY",
];

// ContentTypes will be auto-generated by vite plugin at build time
// For now, use string to allow dynamic collection names

export type SortOrder = 0 | 1 | -1; // Strict type for sort order

export interface TableHeader {
  id?: string;
  name?: string;
  key?: string;
  label: string;
  /** Widget type for Display-pillar list cells (entry-list). */
  widgetName?: string;
  component?: string;
  props?: Record<string, string>;
  sortable?: boolean;
  visible: boolean;
  width?: number;
}

export interface PaginationSettings {
  collectionId: string | null;
  currentPage: number;
  density: "compact" | "normal" | "comfortable";
  displayTableHeaders: TableHeader[];
  filters: Record<string, string>;
  pagesCount?: number;
  rowsPerPage: number;
  sorting: {
    sortedBy: string;
    isSorted: SortOrder;
  };
  totalItems?: number;
}

export interface TablePaginationProps {
  currentPage: number;
  onUpdatePage?: (page: number) => void;
  onUpdateRowsPerPage?: (rows: number) => void;
  pagesCount?: number;
  rowsPerPage: number;
  rowsPerPageOptions?: number[];
  totalItems?: number;
}

export type ContentTypesUnion = ContentTypes | (string & {});
