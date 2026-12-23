/**
 * @file src/plugins/forms/index.server.ts
 * @description Server-side wiring for the Forms plugin.
 *
 * The plugin has no public route: submissions continue to use
 * `POST /api/forms/:collection`, which enforces `formEnabled: true`, the
 * schema-declared field allowlist, honeypot and rate limiting. This module only
 * provisions the definitions collection when the plugin is enabled, so an
 * inactive Forms plugin writes nothing and registers no handler.
 *
 * ### Features:
 * - Idempotent definitions-collection migration (SQLite/PostgreSQL/MariaDB/MongoDB)
 * - No route, hook or submission handler
 */

import type { IDBAdapter } from "@databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { logger } from "@utils/logger";
import type { PluginMigration, PluginServerModule } from "../types";

interface ModelField {
  label: string;
  name: string;
  type: string;
  required?: boolean;
}

async function ensureCollection(
  dbAdapter: IDBAdapter,
  id: string,
  fields: ModelField[],
): Promise<void> {
  const model = {
    _id: id,
    name: id,
    fields,
    status: "publish",
  } as unknown as Parameters<typeof dbAdapter.collection.createModel>[0];
  await dbAdapter.collection.createModel(model, false, withSystemScope("plugin"));
}

export const migrations: PluginMigration[] = [
  {
    id: "001_forms_definitions",
    pluginId: "forms",
    version: 1,
    description: "Create plugin_forms_definitions collection",
    up: async (dbAdapter) => {
      try {
        await ensureCollection(dbAdapter, "plugin_forms_definitions", [
          { label: "Tenant ID", name: "tenantId", type: "text", required: true },
          { label: "Name", name: "name", type: "text", required: true },
          { label: "Slug", name: "slug", type: "text", required: true },
          { label: "Target Collection", name: "targetCollection", type: "text", required: true },
          { label: "Fields", name: "fields", type: "json", required: true },
          { label: "Success Message", name: "successMessage", type: "text" },
          { label: "Redirect URL", name: "redirectUrl", type: "text" },
          { label: "Enabled", name: "enabled", type: "boolean" },
          { label: "Recipients", name: "recipients", type: "json" },
        ]);
        logger.info("[forms] Provisioned form definitions collection");
      } catch (err) {
        // Rethrow: the registry only records a migration as applied when `up`
        // resolves. Swallowing the error made the plugin look enabled with no
        // collection and the workspace showed an empty list forever.
        logger.error("[forms] Definitions migration failed", { err });
        throw err;
      }
    },
  },
];

const serverModule: PluginServerModule = { migrations };

export default serverModule;
