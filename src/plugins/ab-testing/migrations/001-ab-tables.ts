/**
 * @file src/plugins/ab-testing/migrations/001-ab-tables.ts
 * @description Provision the A/B Testing plugin collections through the
 * adapter's collection model — one code path for SQLite, PostgreSQL, MariaDB
 * and MongoDB. No raw SQL and no engine-specific locks.
 *
 * Features:
 * - Experiments, assignments and conversion events
 * - Tenant-scoped rows (every query in the ledger filters by `tenantId`)
 * - Idempotent `createModel` calls
 */

import type { IDBAdapter } from "@databases/db-interface";
import type { PluginMigration } from "../../types";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { logger } from "@utils/logger";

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
    id: "001_ab_experiments",
    pluginId: "ab-testing",
    version: 1,
    description: "Create plugin_ab-testing_experiments collection",
    up: async (dbAdapter) => {
      try {
        await ensureCollection(dbAdapter, "plugin_ab-testing_experiments", [
          { label: "Tenant ID", name: "tenantId", type: "text", required: true },
          { label: "Name", name: "name", type: "text", required: true },
          { label: "Status", name: "status", type: "text", required: true },
          { label: "Placements", name: "placements", type: "json" },
          { label: "Variants", name: "variants", type: "json" },
          { label: "Goal", name: "goal", type: "text", required: true },
          { label: "Window Days", name: "windowDays", type: "number" },
          { label: "Audience", name: "audience", type: "json" },
          { label: "Winner", name: "winner", type: "text" },
        ]);
        logger.info("[ab-testing] Provisioned experiments collection");
      } catch (err) {
        logger.error("[ab-testing] Experiments migration failed", { err });
      }
    },
  },
  {
    id: "002_ab_assignments",
    pluginId: "ab-testing",
    version: 2,
    description: "Create plugin_ab-testing_assignments collection",
    up: async (dbAdapter) => {
      try {
        await ensureCollection(dbAdapter, "plugin_ab-testing_assignments", [
          { label: "Tenant ID", name: "tenantId", type: "text", required: true },
          { label: "Experiment ID", name: "experimentId", type: "text", required: true },
          { label: "Variant ID", name: "variantId", type: "text", required: true },
          { label: "Visitor (pseudonym)", name: "visitorId", type: "text", required: true },
          { label: "Placement", name: "placement", type: "text" },
          { label: "Context", name: "context", type: "json" },
        ]);
        logger.info("[ab-testing] Provisioned assignments collection");
      } catch (err) {
        logger.error("[ab-testing] Assignments migration failed", { err });
      }
    },
  },
  {
    id: "003_ab_events",
    pluginId: "ab-testing",
    version: 3,
    description: "Create plugin_ab-testing_events collection",
    up: async (dbAdapter) => {
      try {
        await ensureCollection(dbAdapter, "plugin_ab-testing_events", [
          { label: "Tenant ID", name: "tenantId", type: "text", required: true },
          { label: "Experiment ID", name: "experimentId", type: "text", required: true },
          { label: "Variant ID", name: "variantId", type: "text", required: true },
          { label: "Visitor (pseudonym)", name: "visitorId", type: "text", required: true },
          { label: "Assignment ID", name: "assignmentId", type: "text", required: true },
          { label: "Goal", name: "goal", type: "text", required: true },
          { label: "Value", name: "value", type: "number" },
        ]);
        logger.info("[ab-testing] Provisioned events collection");
      } catch (err) {
        logger.error("[ab-testing] Events migration failed", { err });
      }
    },
  },
];
