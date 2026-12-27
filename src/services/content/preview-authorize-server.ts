/**
 * @file src/services/content/preview-authorize-server.ts
 * @description Shared Live Preview authorization handler.
 *
 * Both `/api/preview` (the product entry point, reachable without a static API
 * role map) and the legacy `/api/preview/authorize` alias call this handler.
 * Authorization is enforced here: the caller must be authenticated, pass CSRF,
 * and be able to read the collection. The preview secret is generated on first
 * use so Live Preview can be enabled without editing the server environment.
 */

import { previewService } from "@src/services/content/preview-service";
import type { CollectionEntry, Schema } from "@src/content/types";
import { requireEditableWebsiteLicense } from "@src/plugins/editable-website/license-gate.server";
import { json } from "@sveltejs/kit";
import { handleApiError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { isAdmin, isSecureCookieContext } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { getPublicSettingSync } from "@src/services/core/settings-service";

function validatePreviewTargetOrigin(
  previewTargetUrl: string | undefined,
  requestOrigin: string,
): string | undefined {
  if (!previewTargetUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(previewTargetUrl, requestOrigin);
  } catch {
    raise(400, "Invalid previewTargetUrl");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    raise(400, "Invalid previewTargetUrl protocol");
  }
  if (parsed.origin === requestOrigin) return previewTargetUrl;

  const allowedOrigins = new Set<string>([requestOrigin]);
  const configuredProd = getPublicSettingSync("HOST_PROD") || process.env.PUBLIC_SITE_URL;
  const configuredDev = getPublicSettingSync("HOST_DEV");
  for (const candidate of [configuredProd, configuredDev]) {
    if (typeof candidate === "string" && candidate.trim()) {
      try {
        allowedOrigins.add(new URL(candidate.trim()).origin);
      } catch {
        /* ignore malformed setting */
      }
    }
  }
  if (!allowedOrigins.has(parsed.origin)) {
    raise(403, "previewTargetUrl origin is not in the allowed preview origins", "FORBIDDEN");
  }
  return previewTargetUrl;
}

export const handlePreviewAuthorize = async (event: RequestEvent): Promise<Response> => {
  const { request, locals, cookies, url } = event;
  try {
    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    const csrfResult = validateCsrfForRequest(cookies, request, isSecure);
    if (!csrfResult.isValid) {
      raise(403, `Security violation: ${csrfResult.error}`, "CSRF_VIOLATION");
    }

    const user = locals.user;
    if (!user || (user as { isAnonymous?: boolean }).isAnonymous) {
      raise(401, "Authentication required for preview authorization", "UNAUTHORIZED");
    }

    const roles = locals.roles || [];
    const canReadContent =
      locals.isAdmin === true ||
      isAdmin(user) ||
      hasPermissionWithRoles(user, "collections:read", roles) ||
      hasPermissionWithRoles(user, "collection:read", roles);
    if (!canReadContent) {
      raise(403, "Insufficient permissions for preview authorization", "FORBIDDEN");
    }

    await requireEditableWebsiteLicense();

    let body: {
      collectionId?: string;
      entryId?: string;
      language?: string;
      schema?: Schema;
      entry?: CollectionEntry;
      contentLanguage?: string;
      tenantId?: string | null;
      previewTargetUrl?: string;
    };

    try {
      body = await request.json();
    } catch {
      raise(400, "Invalid JSON body");
    }

    const {
      collectionId: rawCollectionId,
      entryId: rawEntryId,
      language,
      schema,
      entry,
      contentLanguage = "en",
      tenantId,
      previewTargetUrl,
    } = body;
    const collectionId = String(
      rawCollectionId ?? (schema as { _id?: unknown } | undefined)?._id ?? "",
    );
    const entryId = String(rawEntryId ?? (entry as { _id?: unknown } | undefined)?._id ?? "");
    const effectiveLanguage = language ?? contentLanguage;
    if (!collectionId || !entryId) {
      raise(400, "collectionId and entryId are required");
    }

    // Never allow a tenant-scoped caller to forge preview tokens for another tenant.
    if (
      tenantId &&
      locals.tenantId &&
      tenantId !== locals.tenantId &&
      !(locals.isAdmin === true && locals.tenantId === "global")
    ) {
      raise(403, "Access denied: cross-tenant preview authorization is not allowed");
    }
    const effectiveTenantId = locals.tenantId ?? null;
    const safeTargetUrl = validatePreviewTargetOrigin(previewTargetUrl, url.origin);
    const cms = locals.cms;
    if (!cms) raise(503, "Content service unavailable");

    const loaded = await cms.collections.findById(collectionId, entryId, {
      user,
      tenantId: effectiveTenantId,
      publicationFilter: "all",
      bypassCache: true,
    });
    if (!loaded.success || !loaded.data) {
      raise(404, "Entry not found or not readable");
    }
    const verifiedSchema = await cms.collections.getSchema(collectionId, effectiveTenantId);

    // First use bootstraps the signing secret (setup does not generate it).
    const secretReady = await previewService.ensurePreviewSecret();
    if (!secretReady) {
      raise(
        503,
        "Preview unavailable — the preview signing secret could not be generated. Check the server logs.",
      );
    }

    const previewUrl = previewService.generatePreviewUrl(
      verifiedSchema,
      loaded.data as CollectionEntry,
      effectiveLanguage,
      effectiveTenantId,
      String(user._id),
      safeTargetUrl,
      url.origin,
    );

    if (!previewUrl) {
      raise(
        503,
        "Preview unavailable — configure PREVIEW_SECRET in system settings or the server environment",
      );
    }

    return json({ previewUrl });
  } catch (err) {
    return handleApiError(err, event);
  }
};
