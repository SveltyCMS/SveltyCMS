/**
 @file src/services/security/gdpr-service.ts
 * @description GDPR Compliance Service for SveltyCMS.
 * Handles "Right to Erasure" and "Right to Access" / Data Portability.
 *
 * Features:
 * - Export user data
 * - Anonymize user data
 * - Erase user identity, sessions, and tokens while preserving the immutable audit ledger
 *
 * ### Audit immutability
 * `audit_logs` rows are part of a tamper-evident SHA-256 hash chain and are kept
 * for legal-obligation retention. GDPR erasure therefore never deletes audit rows:
 * removing any chain row would make verification report tampering, and the chain
 * cannot be rewritten. Deletion/anonymization audit entries use a pseudonymous
 * system actor and the target user id only — never the erased user's email.
 */

import { dbAdapter } from "@databases/db";
import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { auditLogService, AuditEventType } from "./audit-service";
import { invalidateSessionCache } from "@src/databases/auth/session-cache";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import type { DatabaseId } from "@src/content/types";

export class GDPRService {
  private static instance: GDPRService;

  private constructor() {}

  public static getInstance(): GDPRService {
    if (!GDPRService.instance) {
      GDPRService.instance = new GDPRService();
    }
    return GDPRService.instance;
  }

  /**
   * Right to Access (Article 20)
   * Exports all known data for a specific user.
   */
  public async exportUserData(userId: string, tenantId: string): Promise<Record<string, unknown>> {
    if (!dbAdapter) {
      throw new Error("Database adapter is not initialized");
    }

    try {
      // 1. Fetch Core User Profile using Auth Adapter (scoped to tenant)
      // Allow lookup by email address if the input contains '@'
      let userResult: any = null;
      if (userId.includes("@") && typeof dbAdapter.auth.getUserByEmail === "function") {
        userResult = await dbAdapter.auth.getUserByEmail(
          { email: userId.trim(), tenantId: tenantId as DatabaseId },
          { tenantId: tenantId as DatabaseId },
        );
      } else {
        userResult = await dbAdapter.auth.getUserById(userId as DatabaseId, {
          tenantId: tenantId as DatabaseId,
        });
      }

      // Fallback: if user ID was passed but not found, try email just in case
      if (
        !(userResult?.success && userResult?.data) &&
        !userId.includes("@") &&
        typeof dbAdapter.auth.getUserByEmail === "function"
      ) {
        const emailFallback = await dbAdapter.auth.getUserByEmail(
          { email: userId.trim(), tenantId: tenantId as DatabaseId },
          { tenantId: tenantId as DatabaseId },
        );
        if (emailFallback?.success && emailFallback?.data) {
          userResult = emailFallback;
        }
      }

      if (!(userResult?.success && userResult?.data)) {
        throw new Error("User not found or access denied");
      }
      const user = userResult.data;
      const canonicalUserId = String(user._id ?? user.id ?? userId);

      // 2. Fetch User Activity (Audit Logs)
      // Scope the query server-side to this tenant and actor so we never load
      // cross-tenant audit records into memory.
      const logsResult = await auditLogService.queryLogs({
        limit: 1000,
        tenantId: tenantId as DatabaseId,
        filters: { actorId: canonicalUserId },
      });
      const userLogs = logsResult.success ? logsResult.data : [];

      // 3. Log the Export Request
      await auditLogService.log(
        "GDPR Data Export",
        { id: canonicalUserId as any, email: user.email || "", ip: "system" },
        { type: "user", id: canonicalUserId as any },
        AuditEventType.DATA_EXPORT,
        "medium",
        { method: "GDPRService.exportUserData", tenantId },
      );

      return {
        profile: sanitizeUserForClient(user),
        history: userLogs,
        metadata: {
          exportedAt: nowISODateString(),
          version: "1.0",
          tenantId,
        },
      };
    } catch (error) {
      logger.error(`GDPR Export Failed for user ${userId} (tenant: ${tenantId}):`, error);
      throw error;
    }
  }

  /**
   * Right to Erasure (Article 17)
   * Anonymizes PII while preserving data integrity.
   */
  public async anonymizeUser(
    userId: string,
    tenantId: string,
    reason = "User Request",
  ): Promise<boolean> {
    if (!dbAdapter) {
      logger.error("GDPR Erasure Failed: Database adapter not initialized");
      return false;
    }

    try {
      // 1. Fetch User to verify existence (scoped to tenant)
      const userResult = await dbAdapter.auth.getUserById(userId as DatabaseId, {
        tenantId: tenantId as DatabaseId,
      });
      if (!(userResult.success && userResult.data)) {
        throw new Error("User not found or access denied");
      }

      const anonymizedEmail = `deleted-${userId.substring(0, 8)}@anonymized.sveltycms.com`;
      const targetTenant = tenantId as DatabaseId;
      const targetUser = userId as DatabaseId;

      // Capture active sessions before anonymization so L1/L2 session caches are purged immediately.
      const activeSessionsRes = await Promise.resolve(
        dbAdapter.auth?.getActiveSessions?.(targetUser, { tenantId: targetTenant }),
      ).catch(() => null);
      const activeSessionIds =
        activeSessionsRes?.success && Array.isArray(activeSessionsRes.data)
          ? activeSessionsRes.data.map((s) => String(s._id)).filter(Boolean)
          : [];

      // 2. Perform Soft Delete / Anonymization using Auth Adapter (and block the account)
      const updateResult = await dbAdapter.auth.updateUserAttributes(
        targetUser,
        {
          email: anonymizedEmail,
          username: `ghost-${userId.substring(0, 8)}`,
          blocked: true,
        },
        { tenantId: targetTenant },
      );

      if (!updateResult.success) {
        throw new Error(updateResult.error?.message || "Failed to update user attributes");
      }

      // 2b. Revoke all active sessions and publish cross-worker revocation immediately.
      if (typeof dbAdapter.auth?.invalidateAllUserSessions === "function") {
        await Promise.resolve(
          dbAdapter.auth.invalidateAllUserSessions(targetUser, { tenantId: targetTenant }),
        ).catch((err) => logger.debug("GDPR anonymize session invalidation failed", err));
      } else if (typeof dbAdapter.crud?.deleteMany === "function") {
        await Promise.resolve(
          dbAdapter.crud.deleteMany("auth_sessions", { user_id: userId } as never, {
            tenantId: targetTenant,
          }),
        ).catch((err) => logger.debug("GDPR anonymize session cleanup failed", err));
      }
      for (const sessionId of activeSessionIds) {
        invalidateSessionCache(sessionId, targetTenant);
      }
      try {
        const { publishUserRevocation } =
          await import("@src/databases/auth/revocation-publish.server");
        await publishUserRevocation(userId, tenantId);
      } catch (err) {
        logger.debug("GDPR anonymize user revocation publish failed", err);
      }

      // 3. Log the Erasure.
      // Audit rows are immutable and survive anonymization, so never include the
      // original email here: use a pseudonymous system actor and target id only.
      await auditLogService.log(
        "GDPR Data Erasure",
        {
          id: "gdpr-anonymizer" as DatabaseId,
          email: "gdpr-anonymizer@sveltycms.invalid",
          ip: "system",
        },
        { type: "user", id: userId as DatabaseId },
        AuditEventType.DATA_DELETION,
        "high",
        {
          reason,
          action: "anonymize",
          targetUserId: userId,
          newIdentity: anonymizedEmail,
          tenantId,
        },
      );

      logger.info(`User ${userId} anonymized successfully for tenant ${tenantId}.`);
      return true;
    } catch (error) {
      logger.error(`GDPR Erasure Failed for user ${userId} (tenant: ${tenantId}):`, error);
      return false;
    }
  }

  /**
   * Right to Erasure / Deep Wipe (Article 17)
   * Permanently erases user identity, sessions, and tokens.
   *
   * Audit rows are intentionally NOT deleted: they are immutable hash-chained
   * compliance records subject to legal-obligation retention. Deleting an
   * `audit_logs` row (especially a prefix row) breaks `verifyChain()` and cannot
   * be repaired without rewriting history. The erasure itself is recorded with a
   * pseudonymous actor and the target user id only.
   */
  public async eraseUser(
    userId: string,
    tenantId: string,
    reason = "GDPR Article 17 Right to Erasure",
  ): Promise<boolean> {
    if (!dbAdapter) {
      logger.error("GDPR Erasure Failed: Database adapter not initialized");
      return false;
    }

    try {
      const targetTenant = tenantId as DatabaseId;
      const targetUser = userId as DatabaseId;

      // Track whether any deletion strategy actually removed the user so the
      // Article 17 result reflects reality instead of swallowing failures.
      let userDeleted = false;

      // Capture active sessions before deletion so L1/L2 session caches are purged immediately.
      const activeSessionsRes = await dbAdapter.auth
        ?.getActiveSessions?.(targetUser, { tenantId: targetTenant })
        .catch(() => null);
      const activeSessionIds =
        activeSessionsRes?.success && Array.isArray(activeSessionsRes.data)
          ? activeSessionsRes.data.map((s) => String(s._id)).filter(Boolean)
          : [];

      // 1. Invalidate and purge sessions/tokens if auth adapter supports it
      if (dbAdapter.auth?.deleteUserAndSessions) {
        const result = await dbAdapter.auth
          .deleteUserAndSessions(targetUser, { tenantId: targetTenant })
          .catch(() => null);
        if (result?.success && result.data?.deletedUser) {
          userDeleted = true;
        }
      }

      // 2. Cascade delete sessions/tokens via crud if available.
      // Never touch `audit_logs`: the ledger is immutable and retained.
      if (dbAdapter.crud) {
        await Promise.all([
          dbAdapter.crud
            .deleteMany("auth_sessions", { user_id: userId } as any, {
              tenantId: targetTenant,
            })
            .catch((err) => logger.debug("GDPR session cleanup failed", err)),
          dbAdapter.crud
            .deleteMany("auth_tokens", { user_id: userId } as any, {
              tenantId: targetTenant,
            })
            .catch((err) => logger.debug("GDPR token cleanup failed", err)),
        ]);
        const deleteResult = await dbAdapter.crud
          .delete("auth_users", targetUser, {
            permanent: true,
            tenantId: targetTenant,
          })
          .catch(() => null);
        if (deleteResult?.success) {
          userDeleted = true;
        }
      }

      // 3. Fallback direct user delete via auth adapter
      if (dbAdapter.auth?.deleteUser) {
        const deleteResult = await dbAdapter.auth
          .deleteUser(targetUser, { tenantId: targetTenant })
          .catch(() => null);
        if (deleteResult?.success) {
          userDeleted = true;
        }
      }

      // 3b. Evict every session from L1 cache and publish cross-worker revocation.
      for (const sessionId of activeSessionIds) {
        invalidateSessionCache(sessionId, targetTenant);
      }
      try {
        const { publishUserRevocation } =
          await import("@src/databases/auth/revocation-publish.server");
        await publishUserRevocation(userId, tenantId);
      } catch (err) {
        logger.debug("GDPR user revocation publish failed", err);
      }

      // 4. Log erasure audit record with a pseudonymous actor and target id only
      // (no raw email/PII — the entry survives the erasure).
      await auditLogService.log(
        "GDPR Data Erasure",
        {
          id: "gdpr-erasure" as DatabaseId,
          email: "gdpr-erasure@sveltycms.invalid",
          ip: "system",
        },
        { type: "user", id: userId as DatabaseId },
        AuditEventType.DATA_DELETION,
        "high",
        { reason, action: "erase", targetUserId: userId, tenantId },
      );

      logger.info(`User ${userId} permanently erased under GDPR Article 17 (tenant: ${tenantId}).`);
      return userDeleted;
    } catch (error) {
      logger.error(`GDPR Erasure Failed for user ${userId} (tenant: ${tenantId}):`, error);
      return false;
    }
  }
}

export const gdprService = GDPRService.getInstance();
