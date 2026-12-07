/**
 * @file src/routes/api/[...path]/handlers/content-transfer.ts
 * @description Content package import/export handler — handles `/api/content-export/*`
 * and `/api/content-import/*` routes.
 *
 * Content transfer moves editorial records as portable packages with NDJSON streaming,
 * relation remapping, duplicate strategies, and background job support.
 *
 * ### Features:
 * - NDJSON streaming export with manifest and checksums
 * - Plan-first import with conflict preview
 * - Duplicate strategies: skip, update, create-copy, fail
 * - Relation and media reference remapping
 * - Background job integration for large transfers
 * - SHA-256 checksum integrity verification
 * - Tenant-scoped isolation
 * - Inline return for small exports (<1MB), jobId-based for large exports
 */

import { AppError } from "@utils/error-handling";
import { safeContentDispositionFilename } from "@utils/security/constants";
import { json, type RequestEvent } from "@sveltejs/kit";
import { successResponse, errorResponse } from "./base";
import type { DatabaseId } from "@src/content/types";
import type { ContentPackage } from "@src/services/core/content-package-service";
import type { LocalCMS } from "@src/services/sdk";
import { generateUUID } from "@utils/native-utils";
import { isAdmin } from "@src/databases/auth/constants";
import { evaluateSystemAdmin, recordSystemAdminAudit } from "@src/databases/auth/system-admin";

/** Cached lazy handle to the content package service — one module-registry lookup instead of one per call. */
let contentPackageServiceModulePromise:
  | Promise<typeof import("@src/services/core/content-package-service")>
  | undefined;
function loadContentPackageServiceModule(): Promise<
  typeof import("@src/services/core/content-package-service")
> {
  return (contentPackageServiceModulePromise ??=
    import("@src/services/core/content-package-service"));
}

// ---------------------------------------------------------------------------
// In-memory export store for large packages
// ---------------------------------------------------------------------------

/** TTL for stored exports in milliseconds (1 hour). */
const EXPORT_STORE_TTL = 60 * 60 * 1000;

interface StoredExport {
  pkg: ContentPackage;
  createdAt: number;
  userId: string;
  tenantId: string;
}

interface ExportStoreState {
  store: Map<string, StoredExport>;
  sweep: ReturnType<typeof setInterval> | null;
}

/**
 * The store and its sweep timer live on `globalThis`: Vite re-evaluates this
 * handler module on HMR, and a fresh timer per reload would close over the
 * previous module's map and keep it alive forever (the same leak class as the
 * duplicated job-queue pollers). One state object = one sweep per process.
 */
const EXPORT_STORE_KEY = "__sveltycmsContentExportStore";
const globalScope = globalThis as typeof globalThis & {
  [EXPORT_STORE_KEY]?: ExportStoreState;
};
const exportState = (globalScope[EXPORT_STORE_KEY] ??= {
  store: new Map<string, StoredExport>(),
  sweep: null,
});
const exportStore = exportState.store;

function assertExportAccess(
  stored: StoredExport,
  userId: string,
  tenantId: string,
  user: unknown,
): void {
  if (stored.tenantId !== tenantId) {
    throw new AppError("Forbidden: export belongs to another tenant", 403, "FORBIDDEN");
  }
  if (stored.userId !== userId && !isAdmin(user)) {
    throw new AppError("Forbidden: export belongs to another user", 403, "FORBIDDEN");
  }
}

/** Periodic cleanup of expired exports (runs every 5 minutes). */
if (!exportState.sweep) {
  exportState.sweep = setInterval(
    () => {
      const now = Date.now();
      for (const [id, entry] of exportStore) {
        if (now - entry.createdAt > EXPORT_STORE_TTL) {
          exportStore.delete(id);
        }
      }
    },
    5 * 60 * 1000,
  );
  // Never keep the process alive (or the test runner) for expiry sweeps.
  (exportState.sweep as { unref?: () => void }).unref?.();
}

// ---------------------------------------------------------------------------
// Content Export Routes
// ---------------------------------------------------------------------------

/**
 * Handle content export routes under `/api/content-export/*`.
 */
export async function handleContentExportRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, locals } = event;
  const user = locals.user as any;
  const userId = user?._id ?? user?.id ?? "system";
  const action = segments[1];
  const subId = segments[2]; // jobId for jobs/download actions

  // ── POST /api/content-export/validate ──────────────────────────────────
  if (action === "validate" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));
      const { contentPackageService } = await loadContentPackageServiceModule();

      const result = await contentPackageService.validateExport({
        collections: body.collections,
        filter: body.filter,
        locale: body.locale,
        relationDepth: body.relationDepth,
        includeMedia: body.includeMedia,
        tenantId: tenantId as string,
        userId,
      });

      return successResponse(event, result);
    } catch (err) {
      return errorResponse(event, `Export validation failed: ${(err as Error).message}`, 400);
    }
  }

  // ── POST /api/content-export/plan ──────────────────────────────────────
  if (action === "plan" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));
      const { contentPackageService } = await loadContentPackageServiceModule();

      const result = await contentPackageService.planExport({
        collections: body.collections,
        filter: body.filter,
        locale: body.locale,
        relationDepth: body.relationDepth,
        includeMedia: body.includeMedia,
        tenantId: tenantId as string,
        userId,
      });

      return successResponse(event, result);
    } catch (err) {
      return errorResponse(event, `Export planning failed: ${(err as Error).message}`, 400);
    }
  }

  // ── POST /api/content-export/run ───────────────────────────────────────
  if (action === "run" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));
      const { contentPackageService } = await loadContentPackageServiceModule();

      const pkg = await contentPackageService.runExport({
        collections: body.collections,
        filter: body.filter,
        locale: body.locale,
        relationDepth: body.relationDepth,
        includeMedia: body.includeMedia,
        tenantId: tenantId as string,
        userId,
      });

      // Estimate serialized size to decide inline vs jobId
      const serialized = JSON.stringify(pkg);
      const sizeBytes = new TextEncoder().encode(serialized).length;
      const ONE_MB = 1024 * 1024;

      if (sizeBytes < ONE_MB) {
        return successResponse(event, pkg);
      }

      // Large export: store and return unguessable jobId for download
      const jobId = `export_${generateUUID()}`;
      exportStore.set(jobId, {
        pkg,
        createdAt: Date.now(),
        userId,
        tenantId: tenantId as string,
      });

      return successResponse(event, {
        jobId,
        sizeBytes,
        message: `Export completed (${(sizeBytes / ONE_MB).toFixed(1)}MB). Use GET /api/content-export/download/${jobId} to retrieve.`,
      });
    } catch (err) {
      return errorResponse(event, `Export execution failed: ${(err as Error).message}`, 500);
    }
  }

  // ── GET /api/content-export/jobs/:jobId ────────────────────────────────
  if (action === "jobs" && request.method === "GET" && subId) {
    try {
      const { contentPackageService } = await loadContentPackageServiceModule();
      const status = await contentPackageService.getJobStatus(subId);

      if (!status) {
        // Check if it's a stored inline export
        const stored = exportStore.get(subId);
        if (stored) {
          assertExportAccess(stored, userId, tenantId as string, user);
          return successResponse(event, {
            jobId: subId,
            status: "completed",
            progress: 100,
            message: "Export package is ready for download.",
          });
        }
        return errorResponse(event, `Job not found: ${subId}`, 404);
      }

      return successResponse(event, status);
    } catch (err) {
      return errorResponse(event, `Failed to get job status: ${(err as Error).message}`, 500);
    }
  }

  // ── GET /api/content-export/download/:jobId ────────────────────────────
  if (action === "download" && request.method === "GET" && subId) {
    const stored = exportStore.get(subId);
    if (!stored) {
      return errorResponse(event, `Export not found or expired: ${subId}`, 404);
    }

    try {
      assertExportAccess(stored, userId, tenantId as string, user);
    } catch (err) {
      if (err instanceof AppError) return errorResponse(event, err.message, err.status);
      throw err;
    }

    const serialized = JSON.stringify(stored.pkg, null, 2);
    const filename = `content-export-${stored.pkg.manifest.createdAt.replace(/[:.]/g, "-")}.json`;

    return new Response(serialized, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeContentDispositionFilename(filename)}"`,
        "Content-Length": String(new TextEncoder().encode(serialized).length),
      },
    });
  }

  throw new AppError(
    `Content export action "${action || "(none)"}" with method ${request.method} is not implemented`,
    404,
  );
}

// ---------------------------------------------------------------------------
// Content Import Routes
// ---------------------------------------------------------------------------

/**
 * Handle content import routes under `/api/content-import/*`.
 */
export async function handleContentImportRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, locals } = event;
  const user = locals.user as any;
  const userId = user?._id ?? user?.id ?? "system";
  const action = segments[1];
  const subId = segments[2]; // jobId for jobs action

  // ── POST /api/content-import/validate ──────────────────────────────────
  if (action === "validate" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));
      const { contentPackageService } = await loadContentPackageServiceModule();

      // The body IS the ContentPackage. Client tenantId is ignored unless the
      // caller is a system admin (see isSystemAdmin).
      const { tenantId: bodyTenantId, ...pkg } = body as ContentPackage & { tenantId?: string };
      // RULE: honour a client tenant only for a master admin (server-owned
      // claim, global admin role row, no tenant binding) — decided in the one
      // shared decision point. A role string cannot grant this.
      const requestedTenant = typeof bodyTenantId === "string" ? bodyTenantId : "";
      const crossTenant = Boolean(requestedTenant) && requestedTenant !== String(tenantId ?? "");
      const decision = evaluateSystemAdmin(user, locals.roles);
      if (crossTenant) {
        await recordSystemAdminAudit({
          action: "cross_tenant_access",
          result: decision.isSystemAdmin ? "success" : "failure",
          actor: user,
          targetTenantId: requestedTenant,
          path: event.url.pathname,
          details: { reason: decision.reason, operation: "content_import" },
        });
      }
      const effectiveTenant =
        crossTenant && decision.isSystemAdmin ? requestedTenant : (tenantId as string);

      const result = await contentPackageService.validateImport(pkg as ContentPackage, {
        tenantId: effectiveTenant,
        userId,
      });

      return successResponse(event, result);
    } catch (err) {
      return errorResponse(event, `Import validation failed: ${(err as Error).message}`, 400);
    }
  }

  // ── POST /api/content-import/plan ──────────────────────────────────────
  if (action === "plan" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));
      const { contentPackageService } = await loadContentPackageServiceModule();

      // body: ContentPackage JSON + { duplicateStrategy?, tenantId? }
      const {
        duplicateStrategy,
        tenantId: bodyTenantId,
        ...pkg
      } = body as ContentPackage & {
        duplicateStrategy?: string;
        tenantId?: string;
      };

      // RULE: honour a client tenant only for a master admin (server-owned
      // claim, global admin role row, no tenant binding) — decided in the one
      // shared decision point. A role string cannot grant this.
      const requestedTenant = typeof bodyTenantId === "string" ? bodyTenantId : "";
      const crossTenant = Boolean(requestedTenant) && requestedTenant !== String(tenantId ?? "");
      const decision = evaluateSystemAdmin(user, locals.roles);
      if (crossTenant) {
        await recordSystemAdminAudit({
          action: "cross_tenant_access",
          result: decision.isSystemAdmin ? "success" : "failure",
          actor: user,
          targetTenantId: requestedTenant,
          path: event.url.pathname,
          details: { reason: decision.reason, operation: "content_import" },
        });
      }
      const effectiveTenant =
        crossTenant && decision.isSystemAdmin ? requestedTenant : (tenantId as string);

      const result = await contentPackageService.planImport(pkg as ContentPackage, {
        duplicateStrategy: duplicateStrategy as any,
        tenantId: effectiveTenant,
        userId,
      });

      return successResponse(event, result);
    } catch (err) {
      return errorResponse(event, `Import planning failed: ${(err as Error).message}`, 400);
    }
  }

  // ── POST /api/content-import/apply ─────────────────────────────────────
  if (action === "apply" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}));

      if (!body.planId) {
        throw new AppError("planId is required to apply an import plan", 400);
      }

      const { contentPackageService } = await loadContentPackageServiceModule();

      const result = await contentPackageService.applyImport(body.planId, {
        tenantId: tenantId as string,
        userId,
      });

      if (!result.success) {
        return errorResponse(event, result.message, 400);
      }

      return successResponse(event, result);
    } catch (err) {
      return errorResponse(event, `Import apply failed: ${(err as Error).message}`, 500);
    }
  }

  // ── GET /api/content-import/jobs/:jobId ────────────────────────────────
  if (action === "jobs" && request.method === "GET" && subId) {
    try {
      const { contentPackageService } = await loadContentPackageServiceModule();
      const status = await contentPackageService.getJobStatus(subId);

      if (!status) {
        return errorResponse(event, `Job not found: ${subId}`, 404);
      }

      return successResponse(event, status);
    } catch (err) {
      return errorResponse(event, `Failed to get job status: ${(err as Error).message}`, 500);
    }
  }

  throw new AppError(
    `Content import action "${action || "(none)"}" with method ${request.method} is not implemented`,
    404,
  );
}

/**
 * Handle external importer routes under `/api/importers/*`.
 */
export async function handleImporterRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  const { request } = event;
  const action = segments[1];

  if (!action && request.method === "GET") {
    return json(
      {
        success: true,
        message:
          "Use /api/importers/sources to list supported formats, or /api/migration/import to upload files.",
      },
      { status: 200, headers: { Deprecation: "true" } },
    );
  }

  if (action === "sources" && request.method === "GET") {
    return successResponse(event, {
      sources: [
        {
          id: "wordpress",
          name: "WordPress",
          formats: ["wxr", "xml"],
          description: "WordPress WXR export files",
        },
        { id: "drupal", name: "Drupal", formats: ["json"], description: "Drupal JSON:API exports" },
        {
          id: "directus",
          name: "Directus",
          formats: ["json"],
          description: "Directus JSON exports",
        },
        { id: "strapi", name: "Strapi", formats: ["json"], description: "Strapi JSON exports" },
        {
          id: "payload",
          name: "Payload CMS",
          formats: ["json"],
          description: "Payload CMS JSON exports",
        },
        {
          id: "sveltycms",
          name: "SveltyCMS",
          formats: ["ndjson"],
          description: "SveltyCMS content packages",
        },
        { id: "csv", name: "CSV", formats: ["csv"], description: "Comma-separated values" },
        {
          id: "json",
          name: "Generic JSON",
          formats: ["json"],
          description: "Flat or nested JSON arrays",
        },
      ],
    });
  }

  if (action === "validate" && request.method === "POST") {
    return json(
      {
        success: true,
        message:
          "Importer validation — not yet implemented via this endpoint. Use /api/migration/import for file uploads.",
      },
      { status: 501 },
    );
  }

  if (action === "preview" && request.method === "POST") {
    return json(
      {
        success: true,
        message:
          "Importer preview — not yet implemented via this endpoint. Use /api/migration/import for file uploads.",
      },
      { status: 501 },
    );
  }

  if (action === "jobs" && request.method === "POST") {
    return json(
      {
        success: true,
        message:
          "Background import jobs — use the Smart Importer plugin UI or /api/migration/import.",
      },
      { status: 501 },
    );
  }

  throw new AppError(`Importer action "${action || "(none)"}" is not implemented`, 404);
}
