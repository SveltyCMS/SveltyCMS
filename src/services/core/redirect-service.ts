/**
 * @file src/services/core/redirect-service.ts
 * @description Service layer for redirect materialized-view (`redirectsMV`) persistence.
 *
 * Features:
 * - Tenant-scoped reads, upserts, and permanent deletes against `redirectsMV`
 * - Conflict-resilient upsert (update-first on edit, insert-first on create with fallback)
 * - Keeps route handlers decoupled from raw `dbAdapter.crud` calls
 */

import { dbAdapter } from "@src/databases/db";
import type { BaseEntity, DatabaseId, DatabaseResult } from "@src/databases/db-interface";

export interface RedirectMvRow extends BaseEntity {
  _id: DatabaseId;
  tenantId: DatabaseId;
  source: string;
  target: string;
  type: number;
  isRegex: boolean;
  active: boolean;
}

export interface RedirectMvWritePayload {
  _id: DatabaseId;
  tenantId: DatabaseId;
  source: string;
  target: string;
  type: number;
  isRegex: boolean;
  active: boolean;
}

function unavailableResult<T>(): DatabaseResult<T> {
  return {
    success: false,
    message: "Database not initialized",
    error: { code: "DB_UNAVAILABLE", message: "Database not initialized" },
  };
}

export function isRedirectStorageReady(): boolean {
  return Boolean(dbAdapter?.crud);
}

/**
 * List redirect MV rows for a tenant. When multi-tenancy is off (`tenantId` empty
 * or `"default"`), also matches legacy null-tenant and `"default"` rows.
 */
export async function findRedirectMvRows(
  tenantId: string | undefined,
  tenantKeyId: DatabaseId,
  limit = 500,
): Promise<DatabaseResult<RedirectMvRow[]>> {
  if (!dbAdapter?.crud) return unavailableResult<RedirectMvRow[]>();

  const filter =
    tenantId && tenantId !== "default"
      ? { tenantId: tenantKeyId }
      : { $or: [{ tenantId: tenantKeyId }, { tenantId: null }, { tenantId: "default" }] };

  return dbAdapter.crud.findMany<RedirectMvRow>("redirectsMV", filter as Partial<RedirectMvRow>, {
    tenantId: tenantId ? tenantKeyId : undefined,
    limit,
  });
}

/**
 * Upsert a redirect row into `redirectsMV`.
 * - Edit (`isUpdate = true`): update first, falling back to insert if missing.
 * - Create (`isUpdate = false`): insert first, falling back to update on unique race.
 */
export async function upsertRedirectMvRow(
  row: RedirectMvWritePayload,
  options: { isUpdate: boolean; tenantId: DatabaseId },
): Promise<DatabaseResult<RedirectMvRow>> {
  if (!dbAdapter?.crud) return unavailableResult<RedirectMvRow>();

  const { isUpdate, tenantId } = options;
  const payload = row as unknown as Partial<RedirectMvRow>;

  if (isUpdate) {
    const updated = await dbAdapter.crud.update<RedirectMvRow>("redirectsMV", row._id, payload, {
      tenantId,
    });
    if (updated.success) return updated;
    return dbAdapter.crud.insert<RedirectMvRow>(
      "redirectsMV",
      payload as Omit<RedirectMvRow, "_id" | "createdAt" | "updatedAt">,
      {
        tenantId,
      },
    );
  }

  const inserted = await dbAdapter.crud.insert<RedirectMvRow>(
    "redirectsMV",
    payload as Omit<RedirectMvRow, "_id" | "createdAt" | "updatedAt">,
    { tenantId },
  );
  if (inserted.success) return inserted;

  const updated = await dbAdapter.crud.update<RedirectMvRow>("redirectsMV", row._id, payload, {
    tenantId,
  });
  return updated.success ? updated : inserted;
}

/**
 * Permanently delete a redirect row from `redirectsMV`.
 */
export async function deleteRedirectMvRow(
  id: DatabaseId,
  tenantId: DatabaseId,
): Promise<DatabaseResult<void>> {
  if (!dbAdapter?.crud) return unavailableResult<void>();

  return dbAdapter.crud.delete("redirectsMV", id, {
    tenantId,
    permanent: true,
  });
}
