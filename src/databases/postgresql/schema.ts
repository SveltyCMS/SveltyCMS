/**
 * @file src/databases/postgresql/schema/index.ts
 * @description Drizzle schema definitions for PostgreSQL tables
 *
 * This file defines the relational schema for SveltyCMS using Drizzle ORM.
 * All tables include multi-tenant support via nullable tenantId columns.
 * Date fields are stored as TIMESTAMP and converted to ISODateString at boundaries.
 */

import { desc, sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import type { TenantQuota, TenantUsage } from "../db-interface";

// Helper for timestamps
const timestamps = {
  createdAt: timestamp("createdAt")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp("updatedAt")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
};

// Helper for tenantId (nullable for multi-tenant support)
const tenantField = () => varchar("tenantId", { length: 36 });

// Auth Users Table
export const authUsers = pgTable(
  "auth_users",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    email: varchar("email", { length: 255 }).notNull(),
    username: varchar("username", { length: 255 }),
    password: varchar("password", { length: 255 }),
    emailVerified: boolean("emailVerified").notNull().default(false),
    blocked: boolean("blocked").notNull().default(false),
    isAdmin: boolean("isAdmin").notNull().default(false),
    firstName: varchar("firstName", { length: 255 }),
    lastName: varchar("lastName", { length: 255 }),
    avatar: text("avatar"),
    roleIds: jsonb("roleIds").$type<string[]>().notNull().default([]),
    role: varchar("role", { length: 50 }).notNull().default("user"),
    isRegistered: boolean("isRegistered").notNull().default(false),
    is2FAEnabled: boolean("is2FAEnabled").notNull().default(false),
    totpSecret: text("totpSecret"),
    backupCodes: jsonb("backupCodes").$type<string[]>(),
    last2FAVerification: timestamp("last2FAVerification"),
    authenticators: jsonb("authenticators").$type<import("../auth/types").Authenticator[]>(),
    preferences: jsonb("preferences").$type<import("../auth/types").User["preferences"]>(),
    failedAttempts: integer("failedAttempts").notNull().default(0),
    lockoutUntil: timestamp("lockoutUntil"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    emailIdx: index("auth_users_email_idx").on(table.email),
    tenantIdx: index("auth_users_tenant_idx").on(table.tenantId),
    // 🛡️ NULLS NOT DISTINCT: drizzle 0.45 cannot express the PostgreSQL 15+
    // clause, so the boot renderer (system-schema-spec) emits
    // `CREATE UNIQUE INDEX ... (email, tenantId) NULLS NOT DISTINCT` after
    // deduping legacy single-tenant rows — duplicate emails are rejected at
    // the DB level even when tenantId IS NULL.
    emailTenantUnique: unique("auth_users_email_tenant_unique").on(table.email, table.tenantId),
  }),
);

// Auth Sessions Table
export const authSessions = pgTable(
  "auth_sessions",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    user_id: varchar("user_id", { length: 36 }).notNull(),
    expires: timestamp("expires").notNull(),
    tenantId: tenantField(),
    userAgent: varchar("userAgent", { length: 500 }),
    deviceId: varchar("deviceId", { length: 64 }),
    ipAddress: varchar("ipAddress", { length: 64 }),
    amr: jsonb("amr").$type<string[]>(),
    mfaVerifiedAt: timestamp("mfaVerifiedAt"),
    ...timestamps,
  },
  (table) => ({
    userIdx: index("auth_sessions_user_idx").on(table.user_id),
    expiresIdx: index("auth_sessions_expires_idx").on(table.expires),
    tenantIdx: index("auth_sessions_tenant_idx").on(table.tenantId),
  }),
);

// Auth Tokens Table
export const authTokens = pgTable(
  "auth_tokens",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    user_id: varchar("user_id", { length: 36 }).notNull(),
    email: varchar("email", { length: 255 }).notNull(),
    token: varchar("token", { length: 255 }).notNull(),
    type: varchar("type", { length: 50 }).notNull(),
    expires: timestamp("expires").notNull(),
    consumed: boolean("consumed").notNull().default(false),
    blocked: boolean("blocked").notNull().default(false),
    role: varchar("role", { length: 50 }),
    username: varchar("username", { length: 255 }),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    tokenIdx: index("auth_tokens_token_idx").on(table.token),
    userIdx: index("auth_tokens_user_idx").on(table.user_id),
    expiresIdx: index("auth_tokens_expires_idx").on(table.expires),
    tenantIdx: index("auth_tokens_tenant_idx").on(table.tenantId),
    consumedUpdatedIdx: index("auth_tokens_consumed_updated_idx")
      .on(table.updatedAt)
      .where(sql`consumed = TRUE`),
  }),
);

// Roles Table
export const roles = pgTable(
  "roles",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    isAdmin: boolean("isAdmin").notNull().default(false),
    mfaRequired: boolean("mfaRequired").notNull().default(false),
    icon: varchar("icon", { length: 100 }),
    color: varchar("color", { length: 50 }),

    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    nameIdx: index("roles_name_idx").on(table.name),
    tenantIdx: index("roles_tenant_idx").on(table.tenantId),
  }),
);

// Content Nodes Table (Pages/Collections)
export const contentNodes = pgTable(
  "content_nodes",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    path: varchar("path", { length: 500 }).notNull(),
    parentId: varchar("parentId", { length: 36 }),
    nodeType: varchar("nodeType", { length: 50 }).notNull(),
    status: varchar("status", { length: 50 }).notNull().default("draft"),
    name: varchar("name", { length: 500 }),
    slug: varchar("slug", { length: 500 }),
    icon: varchar("icon", { length: 100 }),
    description: text("description"),
    collectionDef: jsonb("collectionDef").$type<import("@src/content/types").Schema>(),
    data: jsonb("data"),
    metadata: jsonb("metadata"),
    translations: jsonb("translations")
      .$type<{ languageTag: string; translationName: string }[]>()
      .default([]),
    position: integer("position").notNull().default(0),
    isPublished: boolean("isPublished").notNull().default(false),
    publishedAt: timestamp("publishedAt"),
    isDeleted: boolean("isDeleted").notNull().default(false),
    deletedAt: timestamp("deletedAt"),
    source: varchar("source", { length: 50 }).notNull().default("filesystem"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    parentIdx: index("content_nodes_parent_idx").on(table.parentId),
    nodeTypeIdx: index("content_nodes_nodeType_idx").on(table.nodeType),
    statusIdx: index("content_nodes_status_idx").on(table.status),
    tenantIdx: index("content_nodes_tenant_idx").on(table.tenantId),
    // Hierarchy navigation: WHERE tenantId = ? AND parentId = ? ORDER BY
    // position, _id rides this index in order (single index scan, no sort).
    childrenIdx: index("content_nodes_children_idx").on(
      table.tenantId,
      table.parentId,
      table.position,
      table._id,
    ),
    pathTenantUnique: unique("content_nodes_path_tenant_unique").on(table.path, table.tenantId),
  }),
);

// Content Drafts Table
export const contentDrafts = pgTable(
  "content_drafts",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    contentId: varchar("contentId", { length: 36 }).notNull(),
    collectionId: varchar("collectionId", { length: 36 }),
    data: jsonb("data").notNull(),
    version: integer("version").notNull().default(1),
    status: varchar("status", { length: 50 }).notNull().default("draft"),
    authorId: varchar("authorId", { length: 36 }).notNull(),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    contentIdx: index("content_drafts_content_idx").on(table.contentId),
    authorIdx: index("content_drafts_author_idx").on(table.authorId),
    statusIdx: index("content_drafts_status_idx").on(table.status),
    tenantIdx: index("content_drafts_tenant_idx").on(table.tenantId),
    // Autosave lookup: (tenantId, collectionId, authorId) + updatedAt DESC.
    collectionAuthorIdx: index("content_drafts_tenant_collection_author_idx").on(
      table.tenantId,
      table.collectionId,
      table.authorId,
      table.updatedAt,
    ),
    // Latest-draft lookup: WHERE contentId = ? ORDER BY version DESC LIMIT 1
    // is a single index probe; the sort order is baked into the index.
    latestIdx: index("content_drafts_latest_idx").on(table.contentId, desc(table.version)),
  }),
);

// Content Revisions Table
export const contentRevisions = pgTable(
  "content_revisions",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    contentId: varchar("contentId", { length: 36 }).notNull(),
    data: jsonb("data").notNull(),
    version: integer("version").notNull().default(1),
    commitMessage: text("commitMessage"),
    authorId: varchar("authorId", { length: 36 }).notNull(),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    // One composite unique replaces the former per-column btree indexes:
    // it answers per-document filtering AND version ordering while
    // guaranteeing no duplicate revision numbers per document.
    contentVersionUnique: unique("content_revisions_content_version_unique").on(
      table.contentId,
      table.version,
    ),
    authorIdx: index("content_revisions_author_idx").on(table.authorId),
    tenantIdx: index("content_revisions_tenant_idx").on(table.tenantId),
  }),
);

// Content Relations Table (generic many-to-many junction)
export const contentRelations = pgTable(
  "content_relations",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    sourceCollection: varchar("sourceCollection", { length: 255 }).notNull(),
    sourceId: varchar("sourceId", { length: 255 }).notNull(),
    fieldName: varchar("fieldName", { length: 255 }).notNull(),
    targetCollection: varchar("targetCollection", { length: 255 }).notNull(),
    targetId: varchar("targetId", { length: 255 }).notNull(),
    sortOrder: integer("sortOrder").notNull().default(0),
    metadata: jsonb("metadata"),
    ...timestamps,
  },
  (table) => ({
    uniqueEdge: unique("content_relations_unique").on(
      table.tenantId,
      table.sourceCollection,
      table.fieldName,
      table.sourceId,
      table.targetId,
    ),
    sourceIdx: index("content_relations_source_idx").on(
      table.tenantId,
      table.sourceCollection,
      table.sourceId,
    ),
    targetIdx: index("content_relations_target_idx").on(
      table.tenantId,
      table.targetCollection,
      table.targetId,
    ),
  }),
);

// Themes Table
export const themes = pgTable(
  "themes",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    path: varchar("path", { length: 500 }).notNull(),
    isActive: boolean("isActive").notNull().default(false),
    isDefault: boolean("isDefault").notNull().default(false),
    config: jsonb("config").notNull(),
    previewImage: text("previewImage"),
    customCss: text("customCss"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    nameIdx: unique("themes_name_tenant_unique").on(table.name, table.tenantId),
    activeIdx: index("themes_active_idx").on(table.isActive),
    tenantIdx: index("themes_tenant_idx").on(table.tenantId),
  }),
);

// Widgets Table
export const widgets = pgTable(
  "widgets",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    isActive: boolean("isActive").notNull().default(true),
    instances: jsonb("instances").notNull().default({}),
    dependencies: jsonb("dependencies").$type<string[]>().notNull().default([]),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    nameIdx: unique("widgets_name_unique").on(table.name),
    activeIdx: index("widgets_active_idx").on(table.isActive),
    tenantIdx: index("widgets_tenant_idx").on(table.tenantId),
  }),
);

// Media Items Table
export const mediaItems = pgTable(
  "media_items",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    filename: varchar("filename", { length: 500 }).notNull(),
    originalFilename: varchar("originalFilename", { length: 500 }).notNull(),
    hash: varchar("hash", { length: 255 }).notNull(),
    path: varchar("path", { length: 1000 }).notNull(),
    size: integer("size").notNull(),
    mimeType: varchar("mimeType", { length: 255 }).notNull(),
    folderId: varchar("folderId", { length: 36 }),
    originalId: varchar("originalId", { length: 36 }),
    thumbnails: jsonb("thumbnails").notNull().default({}),
    metadata: jsonb("metadata").notNull().default({}),
    access: varchar("access", { length: 50 }).notNull().default("public"),
    createdBy: varchar("createdBy", { length: 36 }).notNull(),
    updatedBy: varchar("updatedBy", { length: 36 }).notNull(),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    hashIdx: index("media_items_hash_idx").on(table.hash),
    folderIdx: index("media_items_folder_idx").on(table.folderId),
    createdByIdx: index("media_items_created_by_idx").on(table.createdBy),
    tenantIdx: index("media_items_tenant_idx").on(table.tenantId),
    // 🚀 Media gallery: WHERE tenantId = ? AND folderId = ? ORDER BY updatedAt DESC LIMIT 101
    tenantFolderUpdatedIdx: index("media_items_tenant_folder_updated_idx").on(
      table.tenantId,
      table.folderId,
      table.updatedAt.desc(),
    ),
    tenantUpdatedIdx: index("media_items_tenant_updated_idx").on(
      table.tenantId,
      table.updatedAt.desc(),
    ),
    // Performance: Trigram indexes for fast media searching
    filenameTrgmIdx: index("media_items_filename_trgm_idx").using(
      "gin",
      table.filename.op("gin_trgm_ops"),
    ),
    originalFilenameTrgmIdx: index("media_items_original_filename_trgm_idx").using(
      "gin",
      table.originalFilename.op("gin_trgm_ops"),
    ),
  }),
);

// System Virtual Folders Table
export const systemVirtualFolders = pgTable(
  "system_virtual_folders",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 500 }).notNull(),
    path: varchar("path", { length: 1000 }).notNull(),
    parentId: varchar("parentId", { length: 36 }),
    icon: varchar("icon", { length: 100 }),
    position: integer("position").notNull().default(0),
    type: varchar("type", { length: 50 }).notNull().default("folder"),
    metadata: jsonb("metadata"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    pathIdx: unique("system_virtual_folders_path_unique").on(table.path),
    parentIdx: index("system_virtual_folders_parent_idx").on(table.parentId),
    typeIdx: index("system_virtual_folders_type_idx").on(table.type),
    tenantIdx: index("system_virtual_folders_tenant_idx").on(table.tenantId),
  }),
);

// System Preferences Table
export const systemPreferences = pgTable(
  "system_preferences",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    key: varchar("key", { length: 255 }).notNull(),
    value: jsonb("value"),
    category: varchar("category", { length: 255 }),
    scope: varchar("scope", { length: 50 }).notNull().default("system"),
    userId: varchar("userId", { length: 36 }),
    visibility: varchar("visibility", { length: 50 }).notNull().default("private"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    uniqueKeyTenant: uniqueIndex("system_preferences_key_tenant_unique").on(
      table.key,
      table.tenantId,
    ),
    keyIdx: index("system_preferences_key_idx").on(table.key),
    categoryIdx: index("system_preferences_category_idx").on(table.category),
    scopeIdx: index("system_preferences_scope_idx").on(table.scope),
    userIdx: index("system_preferences_user_idx").on(table.userId),
    tenantIdx: index("system_preferences_tenant_idx").on(table.tenantId),
  }),
);

// Outbox Events Table — Transactional Outbox Pattern
// Events are written in the same transaction as the data change,
// then a background process reads and delivers them reliably.
export const sveltyOutbox = pgTable(
  "svelty_outbox",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    eventType: varchar("eventType", { length: 255 }).notNull(),
    aggregateType: varchar("aggregateType", { length: 255 }).notNull(),
    aggregateId: varchar("aggregateId", { length: 255 }).notNull(),
    payload: jsonb("payload").notNull(),
    status: varchar("status", { length: 50 }).notNull().default("pending"),
    deliveredAt: timestamp("deliveredAt"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("lastError"),
    ...timestamps,
  },
  (table) => ({
    statusIdx: index("outbox_status_idx").on(table.status),
    tenantIdx: index("outbox_tenant_idx").on(table.tenantId),
    eventTypeIdx: index("outbox_event_type_idx").on(table.eventType),
    createdAtIdx: index("outbox_created_at_idx").on(table.createdAt),
    // 🚀 POLLING PARTIAL INDEX: the outbox poller fetches
    // WHERE status='pending' ORDER BY createdAt ASC LIMIT n. The partial index
    // holds only unhandled rows (typically <100) — delivered events drop out of
    // it, so index maintenance on completed rows is zero and the poller scans a
    // single page instead of filtering thousands of historical rows.
    pendingIdx: index("outbox_pending_idx")
      .on(table.createdAt)
      .where(sql`status = 'pending'`),
  }),
);

// Background Jobs Table
export const sveltyJobs = pgTable(
  "svelty_jobs",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    taskType: varchar("taskType", { length: 255 }).notNull(),
    payload: jsonb("payload").notNull(),
    status: varchar("status", { length: 50 }).notNull().default("pending"), // pending, running, completed, failed
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("maxAttempts").notNull().default(3),
    nextRunAt: timestamp("nextRunAt")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    lastError: text("lastError"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    statusIdx: index("svelty_jobs_status_idx").on(table.status),
    nextRunIdx: index("svelty_jobs_next_run_idx").on(table.nextRunAt),
    tenantIdx: index("svelty_jobs_tenant_idx").on(table.tenantId),
    // 🚀 POLLING PARTIAL INDEX: the scheduler polls
    // WHERE status='pending' AND nextRunAt <= now() ORDER BY nextRunAt ASC.
    // Only runnable rows live in the index (sort order baked in), completed
    // rows never pay index maintenance.
    runnableIdx: index("svelty_jobs_runnable_idx")
      .on(table.nextRunAt)
      .where(sql`status = 'pending'`),
  }),
);

// Website Tokens Table
export const websiteTokens = pgTable(
  "website_tokens",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    token: varchar("token", { length: 255 }).notNull(),
    createdBy: varchar("createdBy", { length: 36 }).notNull(),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expiresAt"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    tokenIdx: unique("website_tokens_token_unique").on(table.token),
    nameIdx: index("website_tokens_name_idx").on(table.name),
    tenantIdx: index("website_tokens_tenant_idx").on(table.tenantId),
    tenantNameIdx: index("website_tokens_tenant_name_idx").on(table.tenantId, table.name),
  }),
);

// Plugin: PageSpeed Results Table
export const pluginPagespeedResults = pgTable(
  "plugin_pagespeed_results",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    entryId: varchar("entryId", { length: 36 }).notNull(),
    collectionId: varchar("collectionId", { length: 36 }).notNull(),
    tenantId: tenantField(),
    language: varchar("language", { length: 10 }).notNull().default("en"),
    device: varchar("device", { length: 20 }).notNull().default("mobile"),
    url: varchar("url", { length: 2000 }).notNull(),
    performanceScore: integer("performanceScore").notNull().default(0),
    fetchedAt: timestamp("fetchedAt")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    ...timestamps,
  },
  (table) => ({
    entryIdx: index("plugin_pagespeed_entry_idx").on(table.entryId),
    collectionIdx: index("plugin_pagespeed_collection_idx").on(table.collectionId),
    tenantIdx: index("plugin_pagespeed_tenant_idx").on(table.tenantId),
    deviceIdx: index("plugin_pagespeed_device_idx").on(table.device),
  }),
);

// Plugin States Table
export const pluginStates = pgTable(
  "plugin_states",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    pluginId: varchar("pluginId", { length: 255 }).notNull(),
    tenantId: tenantField(),
    enabled: boolean("enabled").notNull().default(false),
    settings: jsonb("settings"),
    updatedBy: varchar("updatedBy", { length: 36 }),
    ...timestamps,
  },
  (table) => ({
    pluginIdx: index("plugin_states_plugin_idx").on(table.pluginId),
    tenantIdx: index("plugin_states_tenant_idx").on(table.tenantId),
    pluginTenantUnique: unique("plugin_states_plugin_tenant_unique").on(
      table.pluginId,
      table.tenantId,
    ),
  }),
);

// Plugin Migrations Table
export const pluginMigrations = pgTable(
  "plugin_migrations",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    pluginId: varchar("pluginId", { length: 255 }).notNull(),
    migrationId: varchar("migrationId", { length: 255 }).notNull(),
    version: integer("version").notNull(),
    tenantId: tenantField(),
    appliedAt: timestamp("appliedAt")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    ...timestamps,
  },
  (table) => ({
    pluginIdx: index("plugin_migrations_plugin_idx").on(table.pluginId),
    tenantIdx: index("plugin_migrations_tenant_idx").on(table.tenantId),
    pluginMigrationUnique: unique("plugin_migrations_unique").on(
      table.pluginId,
      table.migrationId,
      table.tenantId,
    ),
  }),
);

// Plugin Storage Table
export const pluginStorage = pgTable(
  "plugin_storage",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    plugin: varchar("plugin", { length: 255 }).notNull(),
    collectionName: varchar("collection", { length: 255 }).notNull(),
    tenantId: tenantField(),
    data: jsonb("data").notNull(),
    ...timestamps,
  },
  (table) => ({
    pluginIdx: index("plugin_storage_plugin_idx").on(table.plugin),
    collectionIdx: index("plugin_storage_collection_idx").on(table.collectionName),
    tenantIdx: index("plugin_storage_tenant_idx").on(table.tenantId),
    pluginCollectionIdx: index("plugin_storage_plugin_collection_idx").on(
      table.plugin,
      table.collectionName,
    ),
  }),
);

// Audit Logs Table
export const auditLogs = pgTable(
  "audit_logs",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    action: varchar("action", { length: 255 }).notNull(),
    actorEmail: varchar("actorEmail", { length: 255 }),
    actorId: varchar("actorId", { length: 36 }),
    actorRole: varchar("actorRole", { length: 50 }),
    correlationId: varchar("correlationId", { length: 36 }),
    details: jsonb("details").notNull(),
    errorDetails: text("errorDetails"),
    eventType: varchar("eventType", { length: 100 }).notNull(),
    ipAddress: varchar("ipAddress", { length: 45 }),
    result: varchar("result", { length: 50 }).notNull(),
    sessionId: varchar("sessionId", { length: 36 }),
    severity: varchar("severity", { length: 20 }).notNull(),
    targetId: varchar("targetId", { length: 255 }),
    targetType: varchar("targetType", { length: 100 }),
    timestamp: timestamp("timestamp")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    userAgent: text("userAgent"),
    tenantId: tenantField(),
    previousHash: varchar("previousHash", { length: 64 }),
    chainHash: varchar("chainHash", { length: 64 }),
    chainScope: varchar("chainScope", { length: 36 }),
    ...timestamps,
  },
  (table) => ({
    // BRIN replaces the btree on timestamp: audit logs are append-only and
    // physically ordered by insertion time, so block-range min/max pruning
    // answers time-range scans at ~1/1000th of a btree's footprint.
    // (Names match system-schema-spec; the old audit_* names drifted.)
    timestampBrin: index("audit_logs_timestamp_brin").using("brin", table.timestamp),
    tenantTimestampIdx: index("audit_logs_tenant_timestamp_idx").on(
      table.tenantId,
      desc(table.timestamp),
    ),
    eventTypeIdx: index("audit_logs_event_type_idx").on(table.eventType),
    tenantIdx: index("audit_logs_tenant_idx").on(table.tenantId),
  }),
);

// Tenants Table
export const tenants = pgTable(
  "tenants",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    ownerId: varchar("ownerId", { length: 36 }).notNull(),
    status: varchar("status", { length: 20 }).notNull().default("active"),
    plan: varchar("plan", { length: 20 }).notNull().default("free"),
    quota: jsonb("quota").$type<TenantQuota>().notNull().default({
      maxUsers: 10,
      maxStorageBytes: 1_073_741_824,
      maxCollections: 20,
      maxApiRequestsPerMonth: 10_000,
    }),
    // 🐛 MODULE-LOAD FREEZE FIX: a JS object default with `lastUpdated: new Date()`
    // is evaluated once when this module is imported — every tenant created after
    // server boot would get the boot timestamp. The SQL default evaluates now()
    // per row at insert time instead.
    usage: jsonb("usage")
      .$type<TenantUsage>()
      .notNull()
      .default(
        sql`(jsonb_build_object('usersCount', 0, 'storageBytes', 0, 'collectionsCount', 0, 'apiRequestsMonth', 0, 'lastUpdated', now()))`,
      ),
    settings: jsonb("settings").default({}),
    ...timestamps,
  },
  (table) => ({
    nameIdx: index("tenants_name_idx").on(table.name),
    ownerIdx: index("tenants_owner_idx").on(table.ownerId),
  }),
);

// Redirects Materialized View Table
export const redirectsMV = pgTable(
  "redirects_mv",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    source: text("source").notNull(),
    target: text("target").notNull(),
    type: integer("type").notNull().default(301),
    isRegex: boolean("isRegex").notNull().default(false),
    active: boolean("active").notNull().default(true),
    metadata: jsonb("metadata").default({}),
    ...timestamps,
  },
  (table) => ({
    tenantIdx: index("redirects_mv_tenant_idx").on(table.tenantId),
    sourceIdx: index("redirects_mv_source_idx").on(table.source),
    // 🛡️ Unique partial: serves the request-route lookup
    // (WHERE tenantId = ? AND source = ? AND active = true) exactly and
    // rejects a second ACTIVE redirect for the same source per tenant.
    lookupIdx: uniqueIndex("idx_redirects_mv_lookup")
      .on(table.tenantId, table.source)
      .where(sql`"active" = true`),
  }),
);

// Auth API Keys Table
export const authApiKeys = pgTable(
  "auth_api_keys",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: varchar("name", { length: 255 }).notNull(),
    hash: varchar("hash", { length: 255 }).notNull(),
    prefix: varchar("prefix", { length: 12 }).notNull(),
    userId: varchar("userId", { length: 36 }).notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    revoked: boolean("revoked").notNull().default(false),
    usageCount: integer("usageCount").notNull().default(0),
    lastUsedAt: timestamp("lastUsedAt"),
    lastUsedIp: varchar("lastUsedIp", { length: 45 }),
    expiresAt: timestamp("expiresAt"),
    tenantId: tenantField(),
    ...timestamps,
  },
  (table) => ({
    hashIdx: unique("auth_api_keys_hash_unique").on(table.hash),
    userIdx: index("auth_api_keys_user_idx").on(table.userId),
    tenantIdx: index("auth_api_keys_tenant_idx").on(table.tenantId),
    tenantHashIdx: index("auth_api_keys_tenant_hash_idx").on(table.tenantId, table.hash),
  }),
);

// Workflow Definitions Table
export const workflowDefinitions = pgTable(
  "workflow_definitions",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    collectionId: varchar("collectionId", { length: 255 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    gatePublication: boolean("gatePublication").notNull().default(false),
    states: jsonb("states").notNull().default([]),
    transitions: jsonb("transitions").notNull().default([]),
    ...timestamps,
  },
  (table) => ({
    tenantIdx: index("workflow_def_tenant_idx").on(table.tenantId),
    collectionIdx: index("workflow_def_collection_idx").on(table.collectionId),
  }),
);

// Workflow Instances Table
export const workflowInstances = pgTable(
  "workflow_instances",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    entryId: varchar("entryId", { length: 36 }).notNull(),
    collectionId: varchar("collectionId", { length: 255 }).notNull(),
    currentState: varchar("currentState", { length: 100 }).notNull(),
    assigneeId: varchar("assigneeId", { length: 36 }),
    history: jsonb("history").notNull().default([]),
    ...timestamps,
  },
  (table) => ({
    tenantIdx: index("workflow_inst_tenant_idx").on(table.tenantId),
    entryIdx: index("workflow_inst_entry_idx").on(table.entryId),
  }),
);

// Messages Table (inbox: system notifications + direct messages)
export const messages = pgTable(
  "messages",
  {
    _id: varchar("_id", { length: 36 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: tenantField(),
    senderUserId: varchar("senderUserId", { length: 36 }),
    recipientUserId: varchar("recipientUserId", { length: 36 }),
    recipientRoleId: varchar("recipientRoleId", { length: 36 }),
    kind: varchar("kind", { length: 20 }).notNull().default("notification"),
    subject: varchar("subject", { length: 255 }).notNull(),
    body: text("body").notNull(),
    threadId: varchar("threadId", { length: 36 }),
    dedupeKey: varchar("dedupeKey", { length: 200 }),
    readAt: timestamp("readAt"),
    metadata: jsonb("metadata").notNull().default({}),
    ...timestamps,
  },
  (table) => ({
    recipientUserReadIdx: index("messages_recipient_user_read_idx").on(
      table.recipientUserId,
      table.readAt,
    ),
    recipientRoleReadIdx: index("messages_recipient_role_read_idx").on(
      table.recipientRoleId,
      table.readAt,
    ),
    tenantCreatedIdx: index("messages_tenant_created_idx").on(table.tenantId, table.createdAt),
    // One row per (tenant, dedupeKey). The boot DDL adds NULLS NOT DISTINCT
    // (single-tenant mode must collide on a NULL tenantId); this drizzle
    // declaration cannot express it, so it is documented here instead.
    dedupeUniqueIdx: uniqueIndex("messages_dedupe_unique_idx")
      .on(table.tenantId, table.dedupeKey)
      .where(sql`"dedupeKey" IS NOT NULL`),
  }),
);

// Export all tables as a schema object for Drizzle
export const schema = {
  authUsers,
  authSessions,
  authTokens,
  authApiKeys,
  roles,
  contentNodes,
  contentDrafts,
  contentRevisions,
  contentRelations,
  themes,
  widgets,
  mediaItems,
  systemVirtualFolders,
  systemPreferences,
  sveltyOutbox,
  sveltyJobs,
  websiteTokens,
  pluginPagespeedResults,
  pluginStates,
  pluginStorage,
  pluginMigrations,
  auditLogs,
  tenants,
  redirectsMV,
  workflowDefinitions,
  workflowInstances,
  messages,
};
