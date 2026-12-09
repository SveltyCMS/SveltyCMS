/**
 * @file src/routes/api/[...path]/handlers/media/shared.ts
 * @description Shared helpers for media handler submodules.
 *
 * Features:
 * - Actor ID extraction, error message normalization, and media audit logging
 */

import { logger } from "@utils/logger";
import type { RequestEvent } from "@sveltejs/kit";
import type { User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/databases/db-interface";
import type { FileVersion } from "@src/utils/media/media-storage.server";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";

export type MediaActor =
  | User
  | {
      _id?: DatabaseId;
      id?: DatabaseId | string;
      email?: string;
      username?: string;
      role?: string;
      isAdmin?: boolean;
      permissions?: string[];
      tenantId?: DatabaseId;
      roleIds?: Array<string | DatabaseId>;
    }
  | null
  | undefined;

export interface MediaUploadItemResult {
  success: boolean;
  fileName?: string;
  data?: unknown;
  message?: string;
  file?: Record<string, unknown>;
  error?: string;
}

export interface VersionedMediaRecord {
  versions?: Array<FileVersion & { version?: number }>;
}

export function actorIdOf(user: MediaActor): string {
  return String(user?._id ?? user?.id ?? "");
}

export function extractErrorMessage(err: unknown): string | undefined {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message?: unknown }).message ?? "");
  }
  return undefined;
}

export function isFileLike(value: unknown): value is File {
  return Boolean(
    value &&
    typeof value === "object" &&
    "arrayBuffer" in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function",
  );
}

export async function recordMediaAudit(
  event: RequestEvent,
  user: MediaActor,
  tenantId: DatabaseId,
  eventType: AuditEventType,
  details: Record<string, unknown>,
  severity: "low" | "medium" | "high" = "low",
) {
  try {
    await auditLogService.log(
      eventType,
      {
        id: actorIdOf(user) as DatabaseId,
        email: user?.email || user?.username || "unknown",
        ip: event.getClientAddress(),
      },
      {
        type: "media",
        id: (details.mediaId as DatabaseId) ?? null,
      },
      eventType,
      severity,
      { ...details, tenantId },
    );
  } catch (err) {
    logger.warn("Media audit log write failed (non-fatal):", err);
  }
}
