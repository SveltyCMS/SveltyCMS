/**
 * @file src/routes/api/[...path]/handlers/migrations.ts
 * @description Data migration handler — handles `/api/migrations/*` routes.
 *
 * Migrations transform stored data or schema state in place with plan-first
 * workflow, cross-adapter locking, idempotent operations, and audit integration.
 *
 * ### Features:
 * - Versioned, checksummed migration ledger
 * - Plan-first with risk-scoring and destructive-change gating
 * - Cross-adapter migration lock (PostgreSQL, MariaDB, SQLite, MongoDB)
 * - Postcondition verification against actual DB state
 * - Integration with Collection Builder migration checks
 * - Idempotent apply via planHash deduplication
 * - In-memory plan store for planId-based apply workflow
 */

import { AppError, raise } from "@utils/error-handling";
import { type RequestEvent } from "@sveltejs/kit";
import { successResponse, errorResponse } from "./base";
import { requireAdminUser } from "./system/system-shared";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import type { DatabaseId } from "@src/content/types";
import type { MigrationPlan } from "@src/services/core/migration-engine";
import type { LocalCMS } from "@src/services/sdk";
import { lazyModule } from "@utils/lazy-module";

const loadMigrationEngineModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/migration-engine"),
);

/**
 * Ephemeral in-memory store for migration plans keyed by planId and bound to tenantId.
 * Plans are auto-cleaned after 30 minutes to prevent memory leaks.
 */
const planStore = new Map<string, { plan: MigrationPlan; tenantId: string }>();

/** Cleanup timeout in milliseconds. */
const PLAN_TTL_MS = 30 * 60 * 1000;

/**
 * Resolves a code schema either from the request body or by looking up
 * a collection by name in the content store.
 */
async function resolveCodeSchema(body: Record<string, any>, collectionName?: string): Promise<any> {
  if (body.codeSchema) return body.codeSchema;

  const name = collectionName || body.collectionName;
  if (!name) {
    throw new AppError("collectionName is required when codeSchema is not provided", 400);
  }

  const { contentStore } = await import("@stores/content-registry.svelte");
  const schema = contentStore.getCollection(name);
  if (!schema) {
    throw new AppError(`Collection "${name}" not found`, 404);
  }
  return schema;
}

/**
 * Handle data migration routes under `/api/migrations/*`.
 */
export async function handleMigrationRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  // 🛡️ SECURITY: Defense-in-depth admin gate for data migrations.
  requireAdminUser(event, "Admin access required for data migrations");

  const { request, url } = event;
  const action = segments[1];
  const effectiveTenant = String(tenantId || "global");
  const isSystemAdmin = evaluateSystemAdmin(event.locals.user, event.locals.roles).isSystemAdmin;

  // ── GET /api/migrations/status?collectionId=xyz ──────────────────────────
  if (action === "status" && request.method === "GET") {
    const { MigrationEngine } = await loadMigrationEngineModule();
    const collectionId = url.searchParams.get("collectionId") || undefined;
    const status = await MigrationEngine.getStatus(collectionId);
    return successResponse(event, status);
  }

  // ── GET /api/migrations/history?collectionId=xyz ─────────────────────────
  if (action === "history" && request.method === "GET") {
    const { MigrationEngine } = await loadMigrationEngineModule();
    const collectionId = url.searchParams.get("collectionId") || undefined;
    const history = await MigrationEngine.getHistory(collectionId);
    return successResponse(event, history);
  }

  // ── POST /api/migrations/plan ────────────────────────────────────────────
  if (action === "plan" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const { MigrationEngine } = await loadMigrationEngineModule();

    const codeSchema = await resolveCodeSchema(body);
    const plan = await MigrationEngine.createPlan(codeSchema);

    // Store plan bound to tenantId for later apply/verify via planId
    planStore.set(plan.planId, { plan, tenantId: effectiveTenant });
    const timer = setTimeout(() => planStore.delete(plan.planId), PLAN_TTL_MS);
    if (typeof timer.unref === "function") timer.unref();

    return successResponse(event, plan);
  }

  // ── POST /api/migrations/apply ───────────────────────────────────────────
  if (action === "apply" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const { MigrationEngine } = await loadMigrationEngineModule();

    // Resolve plan: from planStore by planId (tenant-bound), or body.plan (system admin only).
    let plan: MigrationPlan | undefined;
    if (body.plan) {
      if (!isSystemAdmin) {
        raise(
          403,
          "Direct unstored migration plans require system administrator privileges",
          "FORBIDDEN",
        );
      }
      plan = body.plan as MigrationPlan;
    } else if (body.planId) {
      const stored = planStore.get(body.planId);
      if (!stored) {
        raise(
          404,
          `Plan "${body.planId}" not found. It may have expired — create a new plan first.`,
          "PLAN_NOT_FOUND",
        );
      }
      if (stored.tenantId !== effectiveTenant && !isSystemAdmin) {
        raise(403, "Forbidden: migration plan belongs to another tenant", "TENANT_MISMATCH");
      }
      plan = stored.plan;
    }
    if (!plan) {
      raise(400, "Either `plan` or `planId` is required", "BAD_REQUEST");
    }

    // Resolve code schema for the plan's target collection
    const codeSchema = body.codeSchema || (await resolveCodeSchema(body, plan.collectionId));

    const appliedBy = event.locals.user?._id || event.locals.user?.id || event.locals.user?.email;

    const result = await MigrationEngine.applyMigration(plan, codeSchema, {
      confirmed: body.confirmed === true,
      appliedBy,
      tenantId: (tenantId as string) || "global",
    });

    if (!result.success) {
      // Destructive plans without explicit confirmation
      if (result.message?.includes("requires explicit confirmation")) {
        return errorResponse(event, result.message, 400, "CONFIRMATION_REQUIRED");
      }
      // Migration lock held by another instance
      if (
        result.message?.includes("Another migration is in progress") ||
        result.message?.includes("Could not acquire migration lock")
      ) {
        return errorResponse(event, result.message, 409, "LOCK_CONFLICT");
      }
      return errorResponse(event, result.message, 400);
    }

    // Clean up plan store after successful apply
    planStore.delete(plan.planId);

    return successResponse(event, result);
  }

  // ── POST /api/migrations/verify ──────────────────────────────────────────
  if (action === "verify" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const migrationId = typeof body.migrationId === "string" ? body.migrationId.trim() : "";
    const planId = typeof body.planId === "string" ? body.planId.trim() : "";

    if (!migrationId && !planId) {
      throw new AppError("planId is required for verification (or migrationId from apply)", 400);
    }

    const { MigrationEngine } = await loadMigrationEngineModule();

    // Resolve code schema — required for re-running the schema comparison
    const codeSchema = await resolveCodeSchema(body);
    // Apply returns a `migrationId` (the ledger row id) and drops the ephemeral
    // plan; `verifyMigration` resolves a string against the ledger by that id.
    // Keep `planId` working while its in-memory plan is still cached (pre-apply).
    const storedForVerify = planId ? planStore.get(planId) : undefined;
    if (storedForVerify && storedForVerify.tenantId !== effectiveTenant && !isSystemAdmin) {
      raise(403, "Forbidden: migration plan belongs to another tenant", "TENANT_MISMATCH");
    }
    const planOrId = migrationId || storedForVerify?.plan || planId;
    const result = await MigrationEngine.verifyMigration(codeSchema, planOrId, {
      tenantId: (tenantId as string) || "global",
    });

    return successResponse(event, result);
  }

  throw new AppError(
    `Migration action "${action || "(none)"}" with method ${request.method} is not implemented`,
    404,
  );
}
