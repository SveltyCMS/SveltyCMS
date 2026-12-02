/**
 * @file src/routes/(app)/audit-history.remote.ts
 * @description Remote functions for the audit history sidebar widget.
 *
 * Audit entries carry actor e-mail addresses, client IPs and reviewer
 * comments, so reading them is a privileged act: the canonical
 * `config:audit` permission ("View the system audit log") is required, with
 * the usual admin fast-path.
 */

import { getRequestEvent, query } from "$app/server";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { AppError } from "@utils/error-handling";
import * as v from "valibot";

/** Canonical catalog id for reading the audit log (`src/databases/auth/permission-catalog.ts`). */
const AUDIT_READ_PERMISSION = "config:audit";

function requireAuditRead(): App.Locals {
  const event = getRequestEvent();
  const user = getAuthenticatedUser(event.locals);
  if (event.locals.isAdmin === true || isAdmin(user)) return event.locals;
  if (!hasPermissionWithRoles(user, AUDIT_READ_PERMISSION, event.locals.roles ?? [])) {
    throw new AppError("Audit log access required", 403, "FORBIDDEN");
  }
  return event.locals;
}

const queryAuditLogsSchema = v.object({
  targetId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 50),
});

const emptyInputSchema = v.optional(v.object({}), {});

export const queryAuditLogs = query(
  queryAuditLogsSchema,
  async ({
    targetId,
    limit = 50,
  }): Promise<{
    success: boolean;
    data: unknown[];
    message?: string;
  }> => {
    const locals = requireAuditRead();
    const { tenantId } = locals;

    const { auditLogService } = await import("@src/services/security/audit-service");
    const result = await auditLogService.queryLogs({
      filters: { targetId },
      limit,
      tenantId,
    });

    if (!result) {
      return { success: false, data: [], message: "No audit result returned" };
    }

    if (result.success === false) {
      return { success: false, data: [], message: result.message };
    }

    return {
      success: true,
      data: Array.isArray(result.data) ? result.data : [],
    };
  },
);

export const verifyAuditChain = query(emptyInputSchema, async () => {
  const event = getRequestEvent();
  getAuthenticatedUser(event.locals);
  const { tenantId } = event.locals;

  const { auditChainService } = await import("@src/services/audit-chain");
  return auditChainService.verifyChain(tenantId as string | undefined);
});
