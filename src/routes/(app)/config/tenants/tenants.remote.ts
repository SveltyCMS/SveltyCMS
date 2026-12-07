/**
 * @file src/routes/(app)/config/tenants/tenants.remote.ts
 * @description Tenant management remote functions for client-side actions.
 *
 * ### Features:
 * - Multi-tenant enabled guard + super-admin guard before every tenant mutation
 * - Delegates to tenants-actions.server for validation and adapter access
 */

import { command, getRequestEvent } from "$app/server";
import { raise } from "@utils/error-handling";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import * as v from "valibot";

const tenantIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const planSchema = v.picklist(["free", "pro", "enterprise"]);
const quotaSchema = v.object({
  maxUsers: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  maxStorageBytes: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  maxCollections: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  maxApiRequestsPerMonth: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

const toggleTenantStatusSchema = v.object({
  tenantId: tenantIdSchema,
  status: v.picklist(["active", "suspended"]),
});

const createTenantSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  plan: v.optional(planSchema),
  quota: v.optional(quotaSchema),
});

const updateTenantSchema = v.object({
  tenantId: tenantIdSchema,
  name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  plan: v.optional(planSchema),
  quota: v.optional(quotaSchema),
});

const deleteTenantSchema = v.object({
  tenantId: tenantIdSchema,
});

const guardAdmin = () => {
  if (!isMultiTenantEnabled()) {
    raise(403, "Multi-tenancy is not enabled in private configuration", "FORBIDDEN");
  }

  const event = getRequestEvent();

  if (!event.locals.user) {
    raise(401, "Unauthorized", "UNAUTHORIZED");
  }

  // RULE: tenant lifecycle is master-only — the same server-owned claim used
  // by the REST dispatcher and GraphQL tenant resolver.
  if (!evaluateSystemAdmin(event.locals.user, event.locals.roles).isSystemAdmin) {
    raise(403, "Forbidden", "FORBIDDEN");
  }

  if (!event.locals.dbAdapter) {
    raise(500, "Database adapter not available", "INTERNAL_SERVER_ERROR");
  }

  const unscoped = (event.locals as { dbAdapterUnscoped?: typeof event.locals.dbAdapter })
    .dbAdapterUnscoped;
  return {
    dbAdapter: unscoped ?? event.locals.dbAdapter,
    currentTenantId: event.locals.tenantId ?? null,
  };
};

async function withAdminAction<T>(
  action: (
    mod: typeof import("./tenants-actions.server"),
    ctx: ReturnType<typeof guardAdmin>,
  ) => Promise<T>,
): Promise<T> {
  const ctx = guardAdmin();
  const mod = await import("./tenants-actions.server");
  return action(mod, ctx);
}

export const toggleTenantStatus = command(toggleTenantStatusSchema, async (data) =>
  withAdminAction((mod, { dbAdapter }) => mod.toggleTenantStatus(data, dbAdapter)),
);

export const createTenant = command(createTenantSchema, async (data) =>
  withAdminAction((mod, { dbAdapter }) => mod.createTenant(data, dbAdapter)),
);

export const updateTenant = command(updateTenantSchema, async (data) =>
  withAdminAction((mod, { dbAdapter }) => mod.updateTenant(data, dbAdapter)),
);

export const deleteTenant = command(deleteTenantSchema, async (data) =>
  withAdminAction((mod, { dbAdapter, currentTenantId }) =>
    mod.deleteTenant({ tenantId: data.tenantId, currentTenantId }, dbAdapter),
  ),
);
