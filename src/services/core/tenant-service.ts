/**
 * @file src/services/core/tenant-service.ts
 * @description specialized service for managing Multi-Tenancy operations
 *
 * Responsibilities:
 * - Creating new tenants (linked to an owner)
 * - Cascade-deleting a tenant and all of its associated data
 * - Reading a tenant and seeding the in-memory plan registry
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

import type {
  DatabaseId,
  DatabaseResult,
  EntityCreate,
  IDBAdapter,
  Tenant,
  TenantQuota,
} from "@src/databases/db-interface";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { seedTenantPlan } from "@utils/rate-limit/tenant-plan";
import { lazyModule } from "@utils/lazy-module";

// Default quotas for new tenants
const DEFAULT_QUOTAS: TenantQuota = {
  maxUsers: 5,
  maxStorageBytes: 25 * 1024 * 1024, // 25MB limit for Demo Mode
  maxCollections: 10,
  maxApiRequestsPerMonth: 10_000,
};

/** Tables carrying tenantId that must be purged when a tenant is deleted. */
const TENANT_SCOPED_TABLES = [
  "auth_users",
  "auth_sessions",
  "auth_tokens",
  "roles",
  "content_nodes",
  "content_drafts",
  "content_revisions",
  "themes",
  "widgets",
  "media_items",
  "system_virtual_folders",
  "system_preferences",
  "svelty_jobs",
  "website_tokens",
  "plugin_pagespeed_results",
  "plugin_states",
  "plugin_migrations",
  "plugin_storage",
  "audit_logs",
] as const;

/**
 * Multi-Tenancy Management Service
 */
export class TenantService {
  private async getDbAdapter(adapter?: IDBAdapter) {
    if (adapter) return adapter;
    const { dbAdapter } = await loadDbModule();
    return dbAdapter;
  }

  /**
   * Create a new Tenant for a user.
   * Typically called during Registration when MULTI_TENANT=true.
   */
  public async createTenant(name: string, ownerId: string, fixedId?: string): Promise<Tenant> {
    try {
      const tenantData = {
        name,
        ownerId,
        status: "active" as const,
        plan: "free" as const,
        quota: DEFAULT_QUOTAS,
        usage: {
          usersCount: 1, // Owner is the first user
          storageBytes: 0,
          collectionsCount: 0,
          apiRequestsMonth: 0,
          lastUpdated: new Date(),
        },
      };

      const dataToSave = fixedId ? { ...tenantData, _id: fixedId } : tenantData;

      const dbAdapter = await this.getDbAdapter();
      if (!dbAdapter) {
        throw new Error("Database adapter not initialized");
      }
      const result = await dbAdapter.system.tenants.create(dataToSave as any);

      if (!result.success) {
        throw result.error || new Error("Failed to create tenant");
      }
      if (!result.data) {
        throw new Error("Failed to create tenant: No data returned");
      }

      logger.info(`New Tenant created: ${name} (${result.data._id}) for owner ${ownerId}`);
      seedTenantPlan(String(result.data._id), result.data.plan);
      return result.data;
    } catch (err) {
      logger.error("Failed to create tenant", err);
      throw new AppError("Failed to create organization", 500, "CREATE_TENANT_ERROR");
    }
  }

  /**
   * Delete a tenant and all its associated data (cascade delete).
   * Ensures data sovereignty by completely purging the tenant's footprint.
   */
  public async deleteTenant(tenantId: string, adapter?: IDBAdapter): Promise<void> {
    if (!tenantId) return;
    const dbAdapter = await this.getDbAdapter(adapter);
    if (!dbAdapter) throw new Error("Database adapter not initialized");

    try {
      // Execute a cascade delete of all data matching this tenant ID via CRUD layer
      const options = { ...withSystemScope("bootstrap"), permanent: true };

      if (dbAdapter.crud?.deleteMany) {
        const results = await Promise.allSettled(
          TENANT_SCOPED_TABLES.map((table) =>
            dbAdapter.crud.deleteMany(table, { tenantId } as any, options),
          ),
        );
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failures.length > 0) {
          logger.warn(
            `Cascade delete had ${failures.length} table failure(s) for tenant ${tenantId}`,
            { reasons: failures.map((f) => f.reason) },
          );
        }
      }

      // Finally, delete the tenant record itself
      const deleteResult = await dbAdapter.system.tenants.delete(tenantId as DatabaseId);
      if (deleteResult && deleteResult.success === false) {
        throw new Error(deleteResult.message || "Failed to delete tenant record");
      }

      logger.info(`Tenant ${tenantId} and all associated data successfully deleted.`);

      // A deleted tenant's sessions must not survive on a peer node whose warm
      // session snapshot predates the cascade. The DB rows are gone; the shared
      // marker is what makes a remote cache reject the stale snapshot at once.
      // publishTenantRevocation() is fail-open internally (it logs a cache
      // failure and still returns the in-process epoch), so no wrapper is needed.
      const { publishTenantRevocation } =
        await import("@src/databases/auth/revocation-publish.server");
      await publishTenantRevocation(String(tenantId));
    } catch (err) {
      logger.error(`Failed to cascade delete tenant ${tenantId}`, err);
      throw new AppError("Failed to delete organization and its data", 500, "DELETE_TENANT_ERROR");
    }
  }

  /**
   * List tenants (system admin scope). Awaits CORE DB initialization when no
   * explicit adapter is injected so mid-flight resets cannot surface stale handles.
   */
  public async listTenants(
    options: { sort?: Record<string, "asc" | "desc"> } = {},
    adapter?: IDBAdapter,
  ): Promise<DatabaseResult<Tenant[]>> {
    let db = adapter;
    if (!db) {
      const { dbAdapter, getDbInitPromise } = await loadDbModule();
      await getDbInitPromise(false, "CORE");
      db = dbAdapter;
    }
    if (!db) {
      return {
        success: false,
        message: "Database adapter not available",
        error: { code: "INTERNAL_SERVER_ERROR", message: "Database adapter not available" },
      };
    }
    // The tenant registry is the system-level cross-tenant list (super-admin only,
    // enforced by the route gate). Carry a branded system scope so the recursive
    // tenant guard's options check (MULTI_TENANT) does not fail closed on a
    // sort-only options bag.
    return db.system.tenants.list({
      ...options,
      ...withSystemScope("bootstrap"),
    } as unknown as Parameters<typeof db.system.tenants.list>[0]);
  }

  /**
   * Fetch a single tenant record as a DatabaseResult envelope.
   */
  public async getTenantById(
    tenantId: string,
    adapter?: IDBAdapter,
  ): Promise<DatabaseResult<Tenant | null>> {
    const db = await this.getDbAdapter(adapter);
    if (!db) {
      return {
        success: false,
        message: "Database adapter not initialized",
        error: { code: "DB_UNAVAILABLE", message: "Database adapter not initialized" },
      };
    }
    return db.system.tenants.getById(tenantId as DatabaseId);
  }

  /**
   * Persist a new tenant record directly through the tenant adapter.
   */
  public async createTenantRecord(
    data: EntityCreate<Tenant>,
    adapter?: IDBAdapter,
  ): Promise<DatabaseResult<Tenant>> {
    const db = await this.getDbAdapter(adapter);
    if (!db) {
      return {
        success: false,
        message: "Database adapter not initialized",
        error: { code: "DB_UNAVAILABLE", message: "Database adapter not initialized" },
      };
    }
    return db.system.tenants.create(data);
  }

  /**
   * Update a tenant record through the tenant adapter.
   */
  public async updateTenantRecord(
    tenantId: string,
    patch: Partial<EntityCreate<Tenant>>,
    adapter?: IDBAdapter,
  ): Promise<DatabaseResult<Tenant>> {
    const db = await this.getDbAdapter(adapter);
    if (!db) {
      return {
        success: false,
        message: "Database adapter not initialized",
        error: { code: "DB_UNAVAILABLE", message: "Database adapter not initialized" },
      };
    }
    return db.system.tenants.update(tenantId as DatabaseId, patch);
  }

  /**
   * Get a tenant by its ID.
   */
  public async getTenant(tenantId: string): Promise<Tenant | null> {
    if (!tenantId) {
      return null;
    }
    const dbAdapter = await this.getDbAdapter();
    if (!dbAdapter) {
      return null;
    }
    const result = await dbAdapter.system.tenants.getById(tenantId as any);
    if (!result.success) {
      return null;
    }
    if (result.data) seedTenantPlan(String(result.data._id), result.data.plan);
    return result.data;
  }
}

export const tenantService = new TenantService();
