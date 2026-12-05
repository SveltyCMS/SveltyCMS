/**
 * @file src/routes/(app)/config/system-settings/admin.remote.ts
 * @description Admin utility remote functions — cache repair, system operations.
 */

import { command, getRequestEvent } from "$app/server";
import { logger } from "@utils/logger";
import * as v from "valibot";
import { lazyModule } from "@utils/lazy-module";

const optionalEmptyPayloadSchema = v.optional(v.object({}), {});
const testRedisSchema = v.object({
  host: v.optional(v.pipe(v.string(), v.maxLength(255))),
  port: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535))),
  password: v.optional(v.pipe(v.string(), v.maxLength(1024))),
});
const multiTenantConfigSchema = v.object({
  enabled: v.boolean(),
});
const tenantMigrationSchema = v.object({
  direction: v.picklist(["to-multi", "to-single"]),
  tenantId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
});

const loadEngineServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/content/engine.server"),
);

function requireAdminCommand(errorMessage: string): string | null {
  const event = getRequestEvent();
  // These commands rewrite config/private.ts, run an instance-wide migration, or
  // probe internal services. A tenant-bound admin is still an admin for its own
  // tenant, but not a system operator — mirror the global-only gate used by
  // `tenants.remote.ts`.
  if (!event.locals.isAdmin || event.locals.user?.tenantId) {
    return errorMessage;
  }
  return null;
}

/** Reload settings, private config, and multi-tenant caches in parallel after a mode toggle. */
async function reloadMultiTenantRuntimeState(): Promise<void> {
  const [
    { invalidateSettingsCache },
    { clearPrivateConfigCache, loadPrivateConfig },
    { resetMultiTenantCache },
  ] = await Promise.all([
    import("@src/services/core/settings-service"),
    import("@src/databases/config-state"),
    import("@utils/tenant-isolation.server"),
  ]);
  invalidateSettingsCache();
  clearPrivateConfigCache();
  await loadPrivateConfig(true);
  resetMultiTenantCache();
}

export const repairContentCache = command(
  optionalEmptyPayloadSchema,
  async (): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> => {
    const denied = requireAdminCommand("Only administrators can repair the content cache.");
    if (denied) return { success: false, error: denied };

    const event = getRequestEvent();
    const { contentService } = await loadEngineServerModule();

    logger.info(`Repair Cache triggered by user: ${event.locals.user?._id}`);

    try {
      await contentService.fullReload();
      return {
        success: true,
        message: "Content structure cache rebuilt and synchronized successfully.",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Content Cache Repair failed: ${msg}`);
      return { success: false, error: `Repair failed: ${msg}` };
    }
  },
);

export const testRedisConnection = command(
  testRedisSchema,
  async (
    payload,
  ): Promise<{
    success: boolean;
    message?: string;
    latencyMs?: number;
    error?: string;
  }> => {
    const denied = requireAdminCommand("Only administrators can test the Redis connection.");
    if (denied) return { success: false, error: denied };

    const { testRedisConnection: runTest } = await import("@src/services/setup/setup.server");
    return runTest(payload.host || "localhost", Number(payload.port) || 6379, payload.password);
  },
);

export const setMultiTenantConfig = command(
  multiTenantConfigSchema,
  async (
    payload,
  ): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> => {
    const denied = requireAdminCommand("Only administrators can configure multi-tenancy mode.");
    if (denied) return { success: false, error: denied };

    try {
      const { updatePrivateConfigMode } = await import("@src/services/setup/write-private-config");
      await updatePrivateConfigMode({ multiTenant: payload.enabled });
      await reloadMultiTenantRuntimeState();
      return {
        success: true,
        message: `Multi-tenancy has been ${payload.enabled ? "enabled" : "disabled"} in private.ts. A server restart is required for changes to take full effect.`,
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
);

export const runTenantMigration = command(
  tenantMigrationSchema,
  async (
    payload,
  ): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    details?: {
      collectionsMoved: number;
      collectionsSkipped: number;
      mediaFilesMoved: number;
      mediaRecordsUpdated: number;
      warnings: string[];
    };
  }> => {
    const denied = requireAdminCommand("Only administrators can run tenant migration.");
    if (denied) return { success: false, error: denied };

    logger.info(`Tenant migration triggered by user: ${getRequestEvent().locals.user?._id}`);

    try {
      const [{ runFullMigration }, { updatePrivateConfigMode }] = await Promise.all([
        import("@utils/collections-migration.server"),
        import("@src/services/setup/write-private-config"),
      ]);
      const tenantId = payload.tenantId || "primary";

      const result = await runFullMigration(tenantId, payload.direction);

      if (!result.success) {
        return {
          success: false,
          error: result.warnings.join("; ") || "Migration failed",
        };
      }

      // Toggle the MULTI_TENANT flag in config/private.ts ONLY on migration success
      await updatePrivateConfigMode({
        multiTenant: payload.direction === "to-multi",
      });
      await reloadMultiTenantRuntimeState();

      logger.info(
        `[Migration] Set MULTI_TENANT=${payload.direction === "to-multi"} in config/private.ts`,
      );

      const parts: string[] = [];
      if (result.collectionsMoved > 0) parts.push(`${result.collectionsMoved} collection(s) moved`);
      if (result.mediaFilesMoved > 0) parts.push(`${result.mediaFilesMoved} media file(s) moved`);
      if (result.mediaRecordsUpdated > 0)
        parts.push(`${result.mediaRecordsUpdated} DB record(s) updated`);
      if (result.recompiled) parts.push("recompiled");

      const message =
        parts.length > 0
          ? `Migration complete: ${parts.join(", ")}. Restart the server for all changes to take effect.`
          : "Migration complete — nothing needed to move.";

      return {
        success: true,
        message,
        details: {
          collectionsMoved: result.collectionsMoved,
          collectionsSkipped: result.collectionsSkipped,
          mediaFilesMoved: result.mediaFilesMoved,
          mediaRecordsUpdated: result.mediaRecordsUpdated,
          warnings: result.warnings,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Tenant migration failed: ${msg}`);
      return { success: false, error: `Migration failed: ${msg}` };
    }
  },
);

export const detectTenantStructure = command(
  optionalEmptyPayloadSchema,
  async (): Promise<{
    success: boolean;
    isMultiTenant?: boolean;
    needsMigration?: boolean;
    pendingAction?: "to-multi" | "to-single" | null;
    flatCollections?: string[];
    tenantDirectories?: string[];
    warnings?: string[];
    error?: string;
  }> => {
    const denied = requireAdminCommand("Only administrators can inspect tenant structure.");
    if (denied) return { success: false, error: denied };

    try {
      const [{ detectFullStructure }, { isMultiTenantEnabled }] = await Promise.all([
        import("@utils/collections-migration.server"),
        import("@utils/tenant-isolation.server"),
      ]);
      const info = await detectFullStructure();
      const isMultiTenant = isMultiTenantEnabled();
      return {
        success: true,
        isMultiTenant,
        needsMigration: info.needsMigration,
        pendingAction: info.pendingAction,
        flatCollections: info.flatCollections,
        tenantDirectories: info.tenantDirectories,
        warnings: info.warnings,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  },
);
