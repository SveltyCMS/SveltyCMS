/**
 * @file src/routes/api/[...path]/handlers/system.ts
 * @description System dispatcher. Routes namespaces to the split handler modules in `./system/`.
 */

import { AppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { successResponse } from "./base";
// Hot system handlers stay statically imported for zero cold-hit latency on core traffic.
import { handleWidgetRoutes } from "./system/system-widgets";
import { handleSettingsRoutes } from "./system/system-settings";
import { handleSystemMgmtRoutes, handleSetupRoutes } from "./system/system-mgmt";
import { handleTelemetryRoutes, handlePreferenceRoutes } from "./system/system-telemetry";
import { handleHealthRoutes, invalidateHealthCache } from "./system/system-health";
import { handleVersionRoutes } from "./system/system-version";

type SystemHandlerFn = (
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) => Promise<Response | undefined>;

/**
 * Create a cached lazy async wrapper for cold/heavy system sub-handlers
 * (AI, workflows, webhooks, transfer, DB admin, logs, security, VFS, jobs, theme).
 * Keeps heavy dependency trees out of the cold-start module graph while preserving
 * identical async handler exports and paying zero module-lookup overhead after first hit.
 */
import { lazyModule } from "@utils/lazy-module";

function lazySystemHandler<TMod>(
  load: () => Promise<TMod>,
  pick: (mod: TMod) => SystemHandlerFn,
): SystemHandlerFn {
  const loadMod = /* @__PURE__ */ lazyModule(load);
  return async (event, cms, tenantId, segments) => {
    const mod = await loadMod();
    return pick(mod)(event, cms, tenantId, segments);
  };
}

const loadAi = /* @__PURE__ */ lazyModule(() => import("./system/system-ai"));
const loadWorkflows = /* @__PURE__ */ lazyModule(() => import("./system/system-workflows"));
const loadTransfer = /* @__PURE__ */ lazyModule(() => import("./system/system-transfer"));

const handleWebhookRoutes = lazySystemHandler(
  () => import("./system/system-webhooks"),
  (m) => m.handleWebhookRoutes,
);
const handleSystemJobRoutes = lazySystemHandler(
  () => import("./system/system-jobs"),
  (m) => m.handleSystemJobRoutes,
);
const handleAiRoutes = lazySystemHandler(loadAi, (m) => m.handleAiRoutes);
const handleAiBuilderRoutes = lazySystemHandler(loadAi, (m) => m.handleAiBuilderRoutes);
const handleWorkflowRoutes = lazySystemHandler(loadWorkflows, (m) => m.handleWorkflowRoutes);
const handleAutomationRoutes = lazySystemHandler(loadWorkflows, (m) => m.handleAutomationRoutes);
const handleThemeRoutes = lazySystemHandler(
  () => import("./system/system-theme"),
  (m) => m.handleThemeRoutes,
);
const handleImporterRoutes = lazySystemHandler(loadTransfer, (m) => m.handleImporterRoutes);
const handleExportRoutes = lazySystemHandler(loadTransfer, (m) => m.handleExportRoutes);
const handleImportRoutes = lazySystemHandler(loadTransfer, (m) => m.handleImportRoutes);
const handleSystemVirtualFolderRoutes = lazySystemHandler(
  () => import("./system/system-vfs"),
  (m) => m.handleSystemVirtualFolderRoutes,
);
const handlePluginSettingsRoutes = lazySystemHandler(
  () => import("./system/system-plugin-settings"),
  (m) => m.handlePluginSettingsRoutes,
);
const handleDatabaseRoutes = lazySystemHandler(
  () => import("./system/system-database"),
  (m) => m.handleDatabaseRoutes,
);
const handleLogsRoutes = lazySystemHandler(
  () => import("./system/system-logs"),
  (m) => m.handleLogsRoutes,
);
const handleSecurityRoutes = lazySystemHandler(
  () => import("./system/system-security"),
  (m) => m.handleSecurityRoutes,
);

export {
  handleWidgetRoutes,
  handleWebhookRoutes,
  handleSettingsRoutes,
  handleSystemMgmtRoutes,
  handleSetupRoutes,
  handleSystemJobRoutes,
  handleAiRoutes,
  handleAiBuilderRoutes,
  handleWorkflowRoutes,
  handleAutomationRoutes,
  handleTelemetryRoutes,
  handlePreferenceRoutes,
  handleThemeRoutes,
  handleHealthRoutes,
  invalidateHealthCache,
  handleImporterRoutes,
  handleExportRoutes,
  handleImportRoutes,
  handleSystemVirtualFolderRoutes,
  handlePluginSettingsRoutes,
  handleVersionRoutes,
  handleDatabaseRoutes,
  handleLogsRoutes,
  handleSecurityRoutes,
};

export async function handleSystemRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const namespace = segments[0];
  switch (namespace) {
    case "widgets":
      return handleWidgetRoutes(event, cms, tenantId, segments);
    case "system": {
      const action = segments[1] || event.url.searchParams.get("action");
      // `/api/system/ai/...` alias for the AI namespace (`/api/ai/...`).
      if (action === "ai") {
        return handleAiRoutes(event, cms, tenantId, segments.slice(1));
      }
      if (action === "health") {
        return handleHealthRoutes(event, cms, tenantId, segments);
      }
      if (action === "version") {
        return handleVersionRoutes(event, cms, tenantId, segments.slice(1));
      }
      if (action === "hot-collections" && event.request.method === "GET") {
        const { getHotCollections } = await import("@src/services/intelligence/behavioral-learner");
        const hot = getHotCollections(tenantId ?? "global", 20);
        return successResponse(
          event,
          hot.map((c) => c.id),
        );
      }
      if (action === "prewarm-route" && event.request.method === "GET") {
        const targetPath = event.url.searchParams.get("path") || "/dashboard";
        const { routeResourceStateMachine } =
          await import("@src/services/core/route-resource-state-machine");
        const rawUser =
          (event.locals?.user as {
            _id?: unknown;
            id?: unknown;
            role?: string;
            isAdmin?: boolean;
          } | null) ?? null;
        if (!rawUser || (!rawUser._id && !rawUser.id)) {
          throw new AppError("Authentication required", 401);
        }
        const prewarmUser = {
          ...rawUser,
          isAdmin: Boolean(event.locals?.isAdmin ?? rawUser.isAdmin),
          roles: Array.isArray(event.locals?.roles) ? event.locals.roles : [],
        };
        routeResourceStateMachine
          .prewarmRouteResources(targetPath, event.url.origin, tenantId ?? "global", prewarmUser)
          .catch(() => {});
        routeResourceStateMachine
          .speculativePrewarm(targetPath, tenantId ?? "global", event.url.origin, prewarmUser)
          .catch(() => {});
        const spec = routeResourceStateMachine.classifyRouteSpec(targetPath);
        return successResponse(event, {
          path: targetPath,
          lane: spec.lane,
          requiredCacheCategories: spec.requiredCacheCategories,
        });
      }
      if (action === "penalize-bounce" && event.request.method === "POST") {
        const body = await event.request.json().catch(() => ({}));
        const { fromPath, toPath } = body;
        if (fromPath && toPath) {
          const { penalizeTransition } =
            await import("@src/services/intelligence/behavioral-learner");
          penalizeTransition(tenantId ?? "global", fromPath, toPath);
          return successResponse(event, { success: true });
        }
        return successResponse(event, { success: false, error: "Missing paths" }, 400);
      }
      return handleSystemMgmtRoutes(event, cms, tenantId, segments);
    }
    case "metrics":
      return successResponse(
        event,
        await cms.telemetry.checkUpdateStatus({ tenantId: tenantId as any }),
      );
    case "telemetry":
      return handleTelemetryRoutes(event, cms, tenantId, segments);
    case "security":
      return handleSecurityRoutes(event, cms, tenantId, segments);
  }

  throw new AppError(`System endpoint /api/${segments.join("/")} not implemented`, 404);
}
