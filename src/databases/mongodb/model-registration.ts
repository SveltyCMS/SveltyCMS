/**
 * @file src/databases/mongodb/model-registration.ts
 * @description Centralized registration of all system models on a specific Mongoose connection.
 * Ensures consistent schema application, canonical collection names, and avoids
 * "Cast to ObjectId" errors for custom _id fields.
 *
 * Features:
 * - Registers every system/auth/media/content model on the adapter connection so
 *   index provisioning (`createIndexes`) covers TTL, unique, compound and text indexes
 * - Uses canonical physical model names (`system_theme`, `system_widgets`, `tenants`,
 *   `svelty_jobs`, `media`, `media_folders`, `system_virtual_folders`, auth collections)
 */

import type { Connection, Schema as MongooseSchema } from "mongoose";
import { logger } from "@utils/logger";

import {
  contentStructureSchema,
  registerContentStructureDiscriminators,
  draftSchema,
  revisionSchema,
  themeSchema,
  systemSettingSchema,
  systemPreferencesSchema,
  outboxSchema,
  pluginStorageSchema,
  websiteTokenSchema,
  systemVirtualFolderSchema,
  mediaSchema,
  mediaFolderSchema,
  tenantSchema,
  jobSchema,
  roleSchema,
} from "./schema";
import { widgetSchema } from "./widget";
import { UserSchema } from "./auth-user";
import { SessionSchema } from "./auth-session";
import { TokenSchema } from "./auth-token";
import { ApiKeySchema } from "./auth-api-key";

function registerModel(connection: Connection, name: string, schema: MongooseSchema): void {
  if (!connection.models[name]) {
    connection.model(name, schema);
  }
}

/**
 * Registers all core CMS models on the provided connection.
 * This should be called immediately after connection establishment.
 */
export async function registerSystemModels(connection: Connection): Promise<void> {
  try {
    logger.debug("[MongoDB] Registering system models on connection...");

    // Content Structure
    if (!connection.models.system_content_structure) {
      connection.model("system_content_structure", contentStructureSchema);
      registerContentStructureDiscriminators(connection);
    }

    // Drafts
    registerModel(connection, "content_drafts", draftSchema);

    // Revisions
    registerModel(connection, "content_revisions", revisionSchema);

    // Themes
    registerModel(connection, "system_theme", themeSchema);

    // Widgets
    registerModel(connection, "system_widgets", widgetSchema);

    // Settings & Preferences
    registerModel(connection, "SystemSetting", systemSettingSchema);
    registerModel(connection, "SystemPreferences", systemPreferencesSchema);

    // Outbox Events
    registerModel(connection, "OutboxEvent", outboxSchema);

    // Plugin storage (shared JSON store for plugins)
    registerModel(connection, "PluginStorage", pluginStorageSchema);

    // Website tokens & virtual folders
    registerModel(connection, "WebsiteToken", websiteTokenSchema);
    registerModel(connection, "SystemVirtualFolder", systemVirtualFolderSchema);

    // Multi-tenant organizations & background jobs
    registerModel(connection, "Tenant", tenantSchema);
    registerModel(connection, "svelty_jobs", jobSchema);

    // Media items & folders
    registerModel(connection, "media", mediaSchema);
    registerModel(connection, "media_folders", mediaFolderSchema);

    // Auth collections (indexes provisioned at connect, before the lazy ensureAuth path)
    registerModel(connection, "auth_users", UserSchema);
    registerModel(connection, "auth_sessions", SessionSchema);
    registerModel(connection, "auth_tokens", TokenSchema);
    registerModel(connection, "auth_api_keys", ApiKeySchema);
    registerModel(connection, "auth_roles", roleSchema);

    logger.info("[MongoDB] System models registered successfully.");
  } catch (error) {
    logger.error("[MongoDB] Failed to register system models:", error);
    throw error;
  }
}
