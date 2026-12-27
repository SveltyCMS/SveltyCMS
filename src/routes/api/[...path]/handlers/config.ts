/**
 * @file src/routes/api/[...path]/handlers/config.ts
 * @description Configuration promotion handler — handles `/api/config/*` routes.
 *
 * Manages environment configuration promotion: export, plan, apply, status,
 * and resource listing. Uses ConfigService for backend logic and enforces
 * plan-first workflow with audit logging.
 *
 * ### Features:
 * - Deterministic config export with checksums
 * - Plan-first promotion with drift detection
 * - Cross-tenant isolation
 * - Audit log integration
 * - Deprecation-aware (handles legacy /api/config_sync alias)
 */

const loadConfigServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/config-service"),
);

// In-memory plan store for plan-first apply validation

const loadEventBusModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/automation/event-bus"),
);

const planStore = new Map<string, { plan: any; tenantId: string; createdAt: number }>();
const PLAN_STORE_TTL = 30 * 60 * 1000; // 30 minutes

import { raise } from "@utils/error-handling";
import { type RequestEvent } from "@sveltejs/kit";
import { successResponse } from "./base";
import { requireAdminUser } from "./system/system-shared";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import { generateUUID } from "@utils/native-utils";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const VALID_PROMOTION_MODES = new Set(["merge", "add", "mirror", "replace"]);

/**
 * Handle configuration promotion routes under `/api/config/*`.
 */
export async function handleConfigRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  // 🛡️ SECURITY: Defense-in-depth admin gate for configuration promotion.
  requireAdminUser(event, "Admin access required for configuration promotion");

  const { request } = event;
  const effectiveTenant = String(tenantId || "global");
  const isSystemAdmin = evaluateSystemAdmin(event.locals.user, event.locals.roles).isSystemAdmin;

  const action = segments[1]; // e.g., "resources", "status", "export", "plan", "apply", "history"

  // ── Legacy /api/config_sync compatibility (no sub-action) ───────────────
  if (!action && request.method === "GET") {
    const { configService } = await loadConfigServiceModule();
    const status = await configService.getStatus(tenantId as string);
    return new Response(JSON.stringify(status), {
      status: 200,
      headers: { "Content-Type": "application/json", Deprecation: "true" },
    });
  }

  if (!action && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (body?.action !== "import") {
      raise(
        400,
        "Unknown legacy config_sync action. Use POST /api/config/plan followed by POST /api/config/apply.",
        "DEPRECATED_ACTION",
      );
    }

    const { configService } = await loadConfigServiceModule();
    await configService.performImport({ tenantId: tenantId as string });

    return new Response(
      JSON.stringify({
        success: true,
        message:
          "Configuration imported successfully. This endpoint is deprecated; use /api/config/plan and /api/config/apply.",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", Deprecation: "true" },
      },
    );
  }

  // ── GET /api/config/resources ──────────────────────────────────────────
  if (action === "resources" && request.method === "GET") {
    return successResponse(event, {
      resources: [
        {
          type: "collections",
          supported: true,
          description: "Collection schemas and field definitions",
        },
        { type: "roles", supported: true, description: "Role definitions and permissions" },
        { type: "settings", supported: true, description: "Non-secret system settings" },
        { type: "widgets", supported: true, description: "Widget active state" },
        { type: "themes", supported: true, description: "Active theme configuration" },
        { type: "webhooks", supported: true, description: "Webhook definitions" },
        { type: "automations", supported: true, description: "Automation workflow definitions" },
        { type: "workflows", supported: true, description: "Content workflow definitions" },
      ],
      excluded: [
        "users",
        "sessions",
        "api-tokens",
        "secrets",
        "content-entries",
        "media-binaries",
        "audit-logs",
        "job-queue-state",
      ],
    });
  }

  // ── GET /api/config/status ─────────────────────────────────────────────
  if (action === "status" && request.method === "GET") {
    const { configService } = await loadConfigServiceModule();
    const status = await configService.getStatus(tenantId as string);
    return new Response(JSON.stringify(status), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  // ── GET /api/config/exports ────────────────────────────────────────────
  if (action === "exports" && request.method === "GET") {
    const { configService } = await loadConfigServiceModule();
    const exports = await configService.listExports(tenantId as string);
    return successResponse(event, { exports });
  }

  // ── POST /api/config/export ────────────────────────────────────────────
  if (action === "export" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const { configService } = await loadConfigServiceModule();
    const result = await configService.performExport({
      uuids: body.uuids,
      tenantId: tenantId as string,
    });
    return successResponse(event, {
      dirPath: result.dirPath,
      message: "Configuration exported successfully.",
    });
  }

  // ── POST /api/config/plan ──────────────────────────────────────────────
  if (action === "plan" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const rawMode = typeof body.mode === "string" ? body.mode.trim() : "merge";
    const mode = (
      VALID_PROMOTION_MODES.has(rawMode) ? rawMode : "merge"
    ) as import("@src/services/core/config-service").PromotionSafetyMode;

    const { configService } = await loadConfigServiceModule();
    const status = await configService.getStatus(tenantId as string);

    // Build a plan from detected changes matching the chosen safety mode
    const plan = {
      planId: generateUUID(),
      operationType: "config-promotion" as const,
      mode,
      risk: mode === "mirror" || mode === "replace" ? "destructive" : "safe",
      operations: [] as Array<{ action: string; type: string; name: string; uuid: string }>,
      warnings: [] as string[],
      blockedReasons: [] as string[],
      requiresConfirmation: mode === "replace",
    };

    for (const item of status.changes.new) {
      plan.operations.push({ action: "create", type: item.type, name: item.name, uuid: item.uuid });
    }
    for (const item of status.changes.updated) {
      if (mode === "add") {
        plan.warnings.push(
          `Resource "${item.name}" (${item.type}) has updates skipped in "add" mode.`,
        );
      } else {
        plan.operations.push({
          action: "update",
          type: item.type,
          name: item.name,
          uuid: item.uuid,
        });
      }
    }
    for (const item of status.changes.deleted) {
      if (mode === "mirror" || mode === "replace") {
        plan.operations.push({
          action: "delete",
          type: item.type,
          name: item.name,
          uuid: item.uuid,
        });
        plan.risk = "destructive";
        plan.requiresConfirmation = true;
      } else {
        plan.warnings.push(
          `Resource "${item.name}" (${item.type}) exists in DB but not in source. Use "mirror" mode to delete.`,
        );
      }
    }

    for (const req of status.unmetRequirements) {
      plan.blockedReasons.push(`Missing required setting: ${req.key}`);
    }

    // Store plan bound to tenantId for later apply verification with auto-cleanup timer
    planStore.set(plan.planId, { plan, tenantId: effectiveTenant, createdAt: Date.now() });
    const timer = setTimeout(() => planStore.delete(plan.planId), PLAN_STORE_TTL);
    if (typeof timer.unref === "function") timer.unref();

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      eventBus.emit("config.plan.created", {
        tenantId: tenantId as string,
        data: {
          planId: plan.planId,
          mode: plan.mode,
          risk: plan.risk,
          operations: plan.operations.length,
        },
      });
    } catch {
      /* event emission is best-effort */
    }

    return successResponse(event, plan);
  }

  // ── POST /api/config/apply ─────────────────────────────────────────────
  if (action === "apply" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));

    if (!body.planId) {
      raise(400, "planId is required to apply a configuration plan", "BAD_REQUEST");
    }

    // Verify plan exists, belongs to caller's tenant, and hasn't expired
    const stored = planStore.get(body.planId);
    if (!stored) {
      raise(400, "Plan not found or expired. Create a new plan before applying.", "PLAN_NOT_FOUND");
    }
    if (stored.tenantId !== effectiveTenant && !isSystemAdmin) {
      raise(403, "Forbidden: configuration plan belongs to another tenant", "TENANT_MISMATCH");
    }
    if (Date.now() - stored.createdAt > PLAN_STORE_TTL) {
      planStore.delete(body.planId);
      raise(400, "Plan has expired. Create a new plan before applying.", "PLAN_EXPIRED");
    }

    // Verify destructive operations are confirmed
    if (stored.plan.requiresConfirmation && !body.confirmed) {
      raise(
        400,
        "This plan contains destructive operations. Set confirmed: true to proceed.",
        "CONFIRMATION_REQUIRED",
      );
    }

    const { configService } = await loadConfigServiceModule();

    // Re-check status before applying (target may have changed)
    const currentStatus = await configService.getStatus(tenantId as string);
    if (currentStatus.status === "in_sync" && stored.plan.operations.length > 0) {
      // Target changed since plan was created — warn but allow if confirmed
      if (!body.confirmed) {
        raise(
          400,
          "Configuration has changed since the plan was created. Set confirmed: true to proceed.",
          "TARGET_CHANGED",
        );
      }
    }

    await configService.performImport({
      tenantId: tenantId as string,
      mode: stored.plan.mode,
    });

    // Clean up stored plan
    planStore.delete(body.planId);

    return successResponse(event, {
      mode: stored.plan.mode,
      message: "Configuration applied successfully.",
      appliedAt: nowISODateString(),
      operationsApplied: stored.plan.operations.length,
    });
  }

  // ── GET /api/config/history ────────────────────────────────────────────
  if (action === "history" && request.method === "GET") {
    // TODO: Persist and retrieve operation history from audit logs
    raise(501, "Operation history is not yet persisted.", "NOT_IMPLEMENTED");
  }

  raise(
    404,
    `Config action "${action || "(none)"}" with method ${request.method} is not implemented`,
    "NOT_FOUND",
  );
}
