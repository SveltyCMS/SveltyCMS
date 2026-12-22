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
const loadBehavioralLearner = /* @__PURE__ */ lazyModule(
  () => import("@src/services/intelligence/behavioral-learner"),
);
const loadRouteStateMachine = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/route-resource-state-machine"),
);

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
const handleMetricsRoutes = lazySystemHandler(
  () => import("./system/system-metrics"),
  (m) => m.handleMetricsRoutes,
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
  handleMetricsRoutes,
};

const SYSTEM_ACTION_MAP = new Map<string, SystemHandlerFn>([
  [
    "ai",
    (event, cms, tenantId, segments) => handleAiRoutes(event, cms, tenantId, segments.slice(1)),
  ],
  [
    "health",
    (event, cms, tenantId, segments) => handleHealthRoutes(event, cms, tenantId, segments),
  ],
  [
    "version",
    (event, cms, tenantId, segments) =>
      handleVersionRoutes(event, cms, tenantId, segments.slice(1)),
  ],
  [
    "metrics",
    (event, cms, tenantId, segments) =>
      handleMetricsRoutes(event, cms, tenantId, segments.slice(1)),
  ],
  [
    "hot-collections",
    async (event, cms, tenantId, segments) => {
      if (event.request.method !== "GET")
        return handleSystemMgmtRoutes(event, cms, tenantId, segments);
      const { getHotCollections } = await loadBehavioralLearner();
      const hot = getHotCollections(tenantId ?? "global", 20);
      return successResponse(
        event,
        hot.map((c) => c.id),
      );
    },
  ],
  [
    "prewarm-route",
    async (event, cms, tenantId, segments) => {
      if (event.request.method !== "GET")
        return handleSystemMgmtRoutes(event, cms, tenantId, segments);
      const targetPath = event.url.searchParams.get("path") || "/dashboard";
      const { routeResourceStateMachine } = await loadRouteStateMachine();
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
    },
  ],
  [
    "penalize-bounce",
    async (event, cms, tenantId, segments) => {
      if (event.request.method !== "POST")
        return handleSystemMgmtRoutes(event, cms, tenantId, segments);
      const body = await event.request.json().catch(() => ({}));
      const { fromPath, toPath } = body;
      if (fromPath && toPath) {
        const { penalizeTransition } = await loadBehavioralLearner();
        penalizeTransition(tenantId ?? "global", fromPath, toPath);
        return successResponse(event, { success: true });
      }
      return successResponse(event, { success: false, error: "Missing paths" }, 400);
    },
  ],
]);

const SYSTEM_NAMESPACE_MAP = new Map<string, SystemHandlerFn>([
  ["widgets", handleWidgetRoutes],
  [
    "system",
    (event, cms, tenantId, segments) => {
      const action = segments[1] || event.url.searchParams.get("action");
      const handler = action ? SYSTEM_ACTION_MAP.get(action) : undefined;
      return handler
        ? handler(event, cms, tenantId, segments)
        : handleSystemMgmtRoutes(event, cms, tenantId, segments);
    },
  ],
  [
    "metrics",
    async (event, cms, tenantId) =>
      successResponse(event, await cms.telemetry.checkUpdateStatus({ tenantId: tenantId as any })),
  ],
  ["telemetry", handleTelemetryRoutes],
  ["security", handleSecurityRoutes],
]);

export async function handleSystemRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const handler = SYSTEM_NAMESPACE_MAP.get(segments[0]);
  if (handler) {
    return handler(event, cms, tenantId, segments);
  }

  throw new AppError(`System endpoint /api/${segments.join("/")} not implemented`, 404);
}
