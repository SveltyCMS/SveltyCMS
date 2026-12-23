/**
 * @file tests/unit/services/helpers/bulk-operations-fixtures.ts
 * @description Shared schemas, actors, and adapter doubles for bulk-operation guard tests.
 *
 * Features:
 * - plain and ownership-scoped `Posts` schemas
 * - built-in editor/guest grants and users used by the batch precheck
 * - a context builder exposing every bulk adapter call for assertions
 */

import { vi } from "vitest";
import type { Schema } from "@src/content/types";

export const BULK_TENANT = "tenant-1";

export const bulkSchema = {
  _id: "Posts",
  name: "Posts",
  slug: "posts",
  fields: [{ db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" }],
} as unknown as Schema;

/** `scope: "own"` — the row's `authorId` must be the caller. */
export const ownedBulkSchema = {
  ...bulkSchema,
  ownership: { field: "authorId" },
} as unknown as Schema;

// Built-in grant sets: the editor holds the ALIAS verbs, never the canonical id.
export const bulkEditorRole = {
  _id: "editor",
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "collections:create"],
};

export const bulkGuestRole = {
  _id: "guest",
  name: "Guest",
  isAdmin: false,
  permissions: ["collections:read"],
};

export const bulkEditor = { _id: "u-editor", role: "editor" };
export const bulkGuest = { _id: "u-guest", role: "guest" };

export interface BulkAdapterCalls {
  bulkInsert: ReturnType<typeof vi.fn>;
  bulkUpdate: ReturnType<typeof vi.fn>;
  updateMany: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
  findByIds: ReturnType<typeof vi.fn>;
}

export function makeBulkContext(
  rows: readonly Record<string, unknown>[] = [],
  schemaFor: Schema = bulkSchema,
): { ctx: never; calls: BulkAdapterCalls } {
  const calls: BulkAdapterCalls = {
    bulkInsert: vi.fn(async () => ({ success: true, data: [] })),
    bulkUpdate: vi.fn(async () => ({ success: true, data: { modifiedCount: 2 } })),
    updateMany: vi.fn(async () => ({ success: true, data: { modifiedCount: 2 } })),
    deleteMany: vi.fn(async () => ({ success: true, data: { deletedCount: 2 } })),
    findByIds: vi.fn(async () => ({ success: true, data: rows })),
  };
  const ctx = {
    schemaOf: async () => schemaFor,
    getCollectionName: (id: string) => id,
    _dbAdapter: {
      crud: {
        findByIds: calls.findByIds,
        updateMany: calls.updateMany,
        deleteMany: calls.deleteMany,
      },
      batch: { bulkInsert: calls.bulkInsert, bulkUpdate: calls.bulkUpdate },
    },
  } as never;
  return { ctx, calls };
}

export function bulkOptions(user: unknown, roles: unknown[], extra: Record<string, unknown> = {}) {
  return { user, tenantId: BULK_TENANT, roles, skipSideEffects: true, ...extra } as never;
}
