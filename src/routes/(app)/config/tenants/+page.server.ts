/**
 * @file src/routes/(app)/config/tenants/+page.server.ts
 * @description
 * Server-side logic for tenant management.
 * Enforces strict system administrative authorization on page load and status toggle actions.
 * Multi-tenancy must be explicitly enabled in config/private.ts (`MULTI_TENANT=true` or demo mode)
 * before this route can be accessed; otherwise redirects to `/config`.
 * Uses TenantService for database-agnostic multi-DB compatibility.
 */

import { redirect } from "@sveltejs/kit";
import { tenantService } from "@src/services/core/tenant-service";
import { raise, rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";

import type { PageServerLoad } from "./$types";

// Only System Admins with multi-tenancy enabled can access this
export const load: PageServerLoad = async ({ locals }) => {
  if (!isMultiTenantEnabled()) {
    throw redirect(303, "/config");
  }

  const user = getAuthenticatedUser(locals);
  const { isAdmin } = locals;
  if (!isAdmin || user.tenantId) throw redirect(303, "/");

  try {
    const result = await tenantService.listTenants({
      sort: { createdAt: "desc" },
    });

    if (!result.success) {
      logger.error("Failed to list tenants", result.error);
      raise(500, result.message || "Failed to load tenants", "INTERNAL_SERVER_ERROR");
    }

    return {
      tenants: result.data,
    };
  } catch (err) {
    // Re-throw redirects and HTTP errors
    if (err && typeof err === "object" && "status" in err) {
      throw err;
    }
    rethrow(err);
    logger.error("Failed to load tenants", err);
    raise(500, "Failed to load tenants", "INTERNAL_SERVER_ERROR");
  }
};
