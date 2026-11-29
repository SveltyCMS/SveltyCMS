/**
 * @file src/routes/(app)/audit-history.remote.ts
 * @description Remote functions for the audit history sidebar widget.
 */

import { getRequestEvent, query } from "$app/server";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import * as v from "valibot";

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
    const event = getRequestEvent();
    getAuthenticatedUser(event.locals);
    const { tenantId } = event.locals;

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
