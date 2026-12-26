/**
 * @file src/routes/api/[...path]/handlers/media/shared.ts
 * @description Shared helpers for media handler submodules.
 *
 * Features:
 * - Actor ID extraction and error message normalization
 */

import type { User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/databases/db-interface";
import type { FileVersion } from "@src/utils/media/media-storage.server";
import { redactShareLinksMetadata } from "@src/utils/media/share-link-public";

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

/**
 * Recursively removes share-link capabilities (`tokenHash`, `passwordHash`) from
 * a media payload (single item, array of items, or `DatabaseResult` envelope)
 * before it leaves the API.
 */
export function redactMediaPayload<T>(payload: T): T {
  if (Array.isArray(payload)) {
    return payload.map((item) => redactMediaPayload(item)) as T;
  }
  if (!payload || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  // `DatabaseResult` envelopes carry the row(s) under `data`.
  const redactedData =
    record.data && typeof record.data === "object" ? redactMediaPayload(record.data) : record.data;
  const metadata = record.metadata;
  const redactedMetadata =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? redactShareLinksMetadata(metadata as Record<string, unknown>)
      : metadata;
  if (redactedData === record.data && redactedMetadata === metadata) return payload;
  return { ...record, data: redactedData, metadata: redactedMetadata } as T;
}
