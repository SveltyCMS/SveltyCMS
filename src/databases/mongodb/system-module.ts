/**
 * @file src/databases/mongodb/system-module.ts
 * @description Consolidated System management module for MongoDB.
 * Combines system settings, preferences, virtual folders, themes, widgets, and website tokens.
 */

import { DatabaseModule } from "../core/base-adapter";
import type {
  BaseQueryOptions,
  DatabaseId,
  DatabaseResult,
  EntityCreate,
  ISystemAdapter,
  Job,
  MediaItem,
  PaginationOptions,
  QueryFilter,
  SystemVirtualFolder,
  Tenant,
  Theme,
  WebsiteToken,
  Widget,
} from "../db-interface";
import { withSystemScope } from "../system-tenant-scope";
import type { SystemPreferencesDocument } from "@src/content/types";
import { logger } from "@utils/logger";
import type { Model } from "mongoose";
import type { MongoAdapterCore } from "./adapter-core";
import { MongoCrudMethods } from "./crud-methods";
import { createDatabaseError } from "./mongodb-utils";
import {
  systemSettingSchema,
  systemPreferencesSchema,
  type SystemSetting,
  systemVirtualFolderSchema,
  websiteTokenSchema,
  mediaSchema,
  themeSchema,
  tenantSchema,
  jobSchema,
} from "./schema";
import { MongoThemeMethods } from "./theme";
import { MongoSystemVirtualFolderMethods } from "./system-virtual-folder";
import { MongoWidgetMethods, widgetSchema } from "./widget";
import { MongoWebsiteTokenMethods } from "./website-token";
import { nowISODateString } from "@utils/date";

/** Dual-shape tenant parameter accepted by legacy and options-bag callers. */
type TenantScopeInput = BaseQueryOptions | DatabaseId | string | null;

/** Bulk-write error surface returned by Mongoose / MongoDB driver. */
interface MongoBulkWriteErrorShape {
  message?: string;
  code?: unknown;
  writeErrors?: Array<{ errmsg?: string }>;
}

/** Lazily initialized domain helper bundle owned by `MongoSystemModule`. */
interface MongoSystemMethodsBundle {
  preferences: MongoSystemMethods;
  themes: MongoThemeMethods;
  virtualFolder: MongoSystemVirtualFolderMethods;
  widgets: MongoWidgetMethods;
  websiteTokens: MongoWebsiteTokenMethods;
  tenants: {
    create(tenant: EntityCreate<Tenant> & { _id?: DatabaseId }): Promise<DatabaseResult<Tenant>>;
    getById(id: DatabaseId): Promise<DatabaseResult<Tenant | null>>;
    update(id: DatabaseId, data: Partial<EntityCreate<Tenant>>): Promise<DatabaseResult<Tenant>>;
    delete(id: DatabaseId): Promise<DatabaseResult<void>>;
    list(options?: PaginationOptions & BaseQueryOptions): Promise<DatabaseResult<Tenant[]>>;
  };
  jobs: {
    create(job: EntityCreate<Job>): Promise<DatabaseResult<Job>>;
    getById(id: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<Job | null>>;
    getNextReady(limit?: number, options?: BaseQueryOptions): Promise<DatabaseResult<Job[]>>;
    list(
      options?: PaginationOptions & BaseQueryOptions & { status?: string; taskType?: string },
    ): Promise<DatabaseResult<Job[]>>;
    count(filter?: Record<string, unknown>): Promise<DatabaseResult<number>>;
    update(
      id: DatabaseId,
      data: Partial<EntityCreate<Job>>,
      options?: BaseQueryOptions & { filter?: Record<string, unknown> },
    ): Promise<DatabaseResult<Job>>;
    delete(id: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>>;
    cleanup(olderThan: Date, options?: BaseQueryOptions): Promise<DatabaseResult<number>>;
  };
}

/**
 * Accept both shapes the adapters are called with for a tenant:
 * a bare id (`"acme"`) and the SQL-style options object (`{ tenantId: "acme" }`).
 *
 * The `virtualFolder` methods below take a tenant **id**, while shared handlers
 * and page loaders call every adapter with `{ tenantId }`. Passing that object
 * through made mongoose cast `{ tenantId: null }` into the String `tenantId`
 * path and answer 400 — invisible until the suite ran on MongoDB.
 */
function tenantIdOf(value: unknown): string | null {
  if (typeof value === "string") return value || null;
  if (value && typeof value === "object") {
    const tenantId = (value as { tenantId?: unknown }).tenantId;
    return typeof tenantId === "string" && tenantId ? tenantId : null;
  }
  return null;
}

class MongoSystemMethods {
  private readonly SystemPreferencesModel: Model<SystemPreferencesDocument>;
  private readonly SystemSettingModel: Model<SystemSetting>;

  constructor(
    systemPreferencesModel: Model<SystemPreferencesDocument>,
    systemSettingModel: Model<SystemSetting>,
  ) {
    this.SystemPreferencesModel = systemPreferencesModel;
    this.SystemSettingModel = systemSettingModel;
  }

  async get<T>(
    key: string,
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<T | null>> {
    const scope = options.scope || "system";
    try {
      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        const setting = await this.SystemSettingModel.findOne({
          key,
          tenantId: queryTenantId,
        }).lean();
        return { success: true, data: setting ? (setting.value as T) : null };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_GET_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      const userPrefs = await this.SystemPreferencesModel.findOne(
        { userId: options.userId.toString() },
        { [`preferences.${key}`]: 1 },
      ).lean<{ preferences: Record<string, unknown> }>();

      if (!userPrefs?.preferences) {
        return { success: true, data: null };
      }

      const value = key
        .split(".")
        .reduce<unknown>(
          (obj, k) =>
            obj !== null &&
            typeof obj === "object" &&
            (obj as Record<string, unknown>)[k] !== undefined
              ? (obj as Record<string, unknown>)[k]
              : undefined,
          userPrefs.preferences,
        );

      return { success: true, data: (value as T) ?? null };
    } catch (error) {
      return {
        success: false,
        message: `Failed to get preference '${key}'`,
        error: createDatabaseError(
          error,
          "PREFERENCE_GET_ERROR",
          `Failed to get preference '${key}'`,
        ),
      };
    }
  }

  async set<T>(
    key: string,
    value: T,
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      category?: string;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<void>> {
    try {
      const scope = options.scope || "system";
      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        const updateData: Record<string, unknown> = {
          value,
          updatedAt: new Date(),
          tenantId: queryTenantId,
        };
        if (options.category) {
          updateData.category = options.category;
        }
        await this.SystemSettingModel.updateOne(
          { key, tenantId: queryTenantId },
          { $set: updateData },
          { upsert: true },
        );
        return { success: true, data: undefined };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_SET_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      await this.SystemPreferencesModel.updateOne(
        { userId: options.userId.toString() },
        { $set: { [`preferences.${key}`]: value }, updatedAt: new Date() },
        { upsert: true },
      );
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: `Failed to set preference '${key}'`,
        error: createDatabaseError(
          error,
          "PREFERENCE_SET_ERROR",
          `Failed to set preference '${key}'`,
        ),
      };
    }
  }

  async delete(
    key: string,
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<void>> {
    try {
      const scope = options.scope || "system";
      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        const result = await this.SystemSettingModel.deleteOne({
          key,
          tenantId: queryTenantId,
        });
        if (result.deletedCount === 0) {
          logger.warn(
            `System setting '${key}' not found for deletion${queryTenantId ? ` in tenant ${queryTenantId}` : ""}.`,
          );
        }
        return { success: true, data: undefined };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_DELETE_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      const result = await this.SystemPreferencesModel.updateOne(
        { userId: options.userId.toString() },
        { $unset: { [`preferences.${key}`]: "" } },
      );

      if (result.modifiedCount === 0) {
        logger.warn(
          `User preference '${key}' not found for user '${options.userId}' during deletion.`,
        );
      }
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: `Failed to delete preference '${key}'`,
        error: createDatabaseError(
          error,
          "PREFERENCE_DELETE_ERROR",
          `Failed to delete preference '${key}'`,
        ),
      };
    }
  }

  async getMany<T>(
    keys: string[],
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<Record<string, T>>> {
    try {
      if (keys.length === 0) {
        return { success: true, data: {} };
      }

      const scope = options.scope || "system";
      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        const settings = await this.SystemSettingModel.find({
          key: { $in: keys },
          tenantId: queryTenantId,
        }).lean();
        const result = settings.reduce(
          (acc, setting) => {
            acc[setting.key] = setting.value as T;
            return acc;
          },
          {} as Record<string, T>,
        );
        return { success: true, data: result };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_GET_MANY_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      const projection = keys.reduce(
        (acc, key) => {
          acc[`preferences.${key}`] = 1;
          return acc;
        },
        {} as Record<string, number>,
      );

      const userPrefs = await this.SystemPreferencesModel.findOne(
        { userId: options.userId.toString() },
        projection,
      ).lean<{ preferences: Record<string, T> }>();

      if (!userPrefs?.preferences) {
        return { success: true, data: {} };
      }

      const result = keys.reduce(
        (acc, key) => {
          if (key in userPrefs.preferences) {
            acc[key] = userPrefs.preferences[key];
          }
          return acc;
        },
        {} as Record<string, T>,
      );
      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        message: "Failed to get multiple preferences",
        error: createDatabaseError(
          error,
          "PREFERENCE_GET_MANY_ERROR",
          "Failed to get multiple preferences",
        ),
      };
    }
  }

  async getByCategory<T>(
    category: string,
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<Record<string, T>>> {
    try {
      const scope = options.scope || "system";
      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        const settings = await this.SystemSettingModel.find({
          category,
          tenantId: queryTenantId,
        }).lean();
        const result = settings.reduce(
          (acc, setting) => {
            acc[setting.key] = setting.value as T;
            return acc;
          },
          {} as Record<string, T>,
        );
        return { success: true, data: result };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_GET_BY_CATEGORY_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      const userPrefs = await this.SystemPreferencesModel.findOne({
        userId: options.userId.toString(),
      }).lean<{ preferences?: Record<string, unknown> }>();

      if (!userPrefs?.preferences) {
        return { success: true, data: {} };
      }

      const result: Record<string, T> = {};
      const prefix = `${category}.`;
      for (const [key, val] of Object.entries(userPrefs.preferences)) {
        if (key.startsWith(prefix)) {
          result[key.slice(prefix.length)] = val as T;
        }
      }
      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        message: `Failed to get preferences for category '${category}'`,
        error: createDatabaseError(
          error,
          "PREFERENCE_GET_BY_CATEGORY_ERROR",
          `Failed to get preferences for category '${category}'`,
        ),
      };
    }
  }

  async setMany<T>(
    preferences: Array<{
      key: string;
      value: T;
      scope?: "user" | "system";
      userId?: DatabaseId;
      category?: string;
      tenantId?: DatabaseId | null;
    }>,
    options?: {
      tenantId?: DatabaseId | null;
    },
  ): Promise<DatabaseResult<void>> {
    try {
      if (preferences.length === 0) {
        return { success: true, data: undefined };
      }

      const systemPrefs = preferences.filter((p) => (p.scope || "system") === "system");
      const userPrefs = preferences.filter((p) => p.scope === "user");

      if (systemPrefs.length > 0) {
        const operations = systemPrefs.map((pref) => {
          const queryTenantId = pref.tenantId || options?.tenantId || null;
          const updateData: Record<string, unknown> = {
            value: pref.value,
            updatedAt: nowISODateString(),
            tenantId: queryTenantId,
          };
          if (pref.category) {
            updateData.category = pref.category;
          }
          return {
            updateOne: {
              filter: { key: pref.key, tenantId: queryTenantId },
              update: { $set: updateData },
              upsert: true,
            },
          };
        });
        await this.SystemSettingModel.bulkWrite(operations, { ordered: false });
      }

      if (userPrefs.length > 0) {
        const prefsByUser = userPrefs.reduce(
          (acc, pref) => {
            if (!pref.userId) {
              throw createDatabaseError(
                new Error("MISSING_USER_ID"),
                "VALIDATION_ERROR",
                "User ID is required for user-scoped preferences.",
              );
            }
            const userIdStr = pref.userId.toString();
            if (!acc[userIdStr]) {
              acc[userIdStr] = [];
            }
            acc[userIdStr].push(pref);
            return acc;
          },
          {} as Record<string, typeof userPrefs>,
        );

        const operations = Object.entries(prefsByUser).map(([userIdStr, prefs]) => {
          const setFields = prefs.reduce(
            (acc, pref) => {
              acc[`preferences.${pref.key}`] = pref.value;
              return acc;
            },
            { updatedAt: new Date() } as Record<string, unknown>,
          );

          return {
            updateOne: {
              filter: { userId: userIdStr },
              update: { $set: setFields },
              upsert: true,
            },
          };
        });
        await this.SystemPreferencesModel.bulkWrite(operations, { ordered: false });
      }
      return { success: true, data: undefined };
    } catch (error: unknown) {
      const mongoErr = error as MongoBulkWriteErrorShape;
      logger.error("❌ MongoDB setMany failed:", {
        error: mongoErr?.message,
        code: mongoErr?.code,
        writeErrors: mongoErr?.writeErrors?.length,
        firstError: mongoErr?.writeErrors?.[0]?.errmsg,
      });
      return {
        success: false,
        message: "Failed to set multiple preferences",
        error: createDatabaseError(
          error,
          "PREFERENCE_SET_MANY_ERROR",
          mongoErr?.message || "Failed to set multiple preferences",
        ),
      };
    }
  }

  async deleteMany(
    keys: string[],
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<void>> {
    const scope = options.scope || "system";
    try {
      if (keys.length === 0) {
        return { success: true, data: undefined };
      }

      if (scope === "system") {
        const queryTenantId = options.tenantId || null;
        await this.SystemSettingModel.deleteMany({
          key: { $in: keys },
          tenantId: queryTenantId,
        });
        return { success: true, data: undefined };
      }

      if (!options.userId) {
        return {
          success: false,
          message: "User ID is required for user-scoped preferences.",
          error: createDatabaseError(
            new Error("Missing User ID"),
            "PREFERENCE_DELETE_MANY_ERROR",
            "User ID is required for user-scoped preferences.",
          ),
        };
      }

      const unsetFields = keys.reduce(
        (acc, key) => {
          acc[`preferences.${key}`] = "";
          return acc;
        },
        {} as Record<string, string>,
      );

      await this.SystemPreferencesModel.updateOne(
        { userId: options.userId.toString() },
        { $unset: unsetFields },
      );
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: "Failed to delete multiple preferences",
        error: createDatabaseError(
          error,
          "PREFERENCE_DELETE_MANY_ERROR",
          "Failed to delete multiple preferences",
        ),
      };
    }
  }

  async clear(
    options: {
      scope?: "user" | "system";
      userId?: DatabaseId;
      tenantId?: DatabaseId | null;
    } = {},
  ): Promise<DatabaseResult<void>> {
    const scope = options.scope || "system";
    try {
      if (scope === "system") {
        const queryTenantId = options.tenantId === undefined ? null : options.tenantId;
        await this.SystemSettingModel.deleteMany({ tenantId: queryTenantId });
        return { success: true, data: undefined };
      }

      if (!options.userId && !options.tenantId) {
        return {
          success: false,
          message:
            "User ID or Tenant ID is required for user-scoped clear operation to prevent global data loss.",
          error: {
            code: "SECURITY_BLOCK",
            message: "Global user preference purge rejected",
          },
        };
      }

      if (options.userId) {
        await this.SystemPreferencesModel.deleteMany({
          userId: options.userId.toString(),
        });
      } else if (options.tenantId !== undefined) {
        await this.SystemPreferencesModel.deleteMany({
          tenantId: options.tenantId,
        });
      } else {
        return {
          success: false,
          message: "Invalid arguments for user-scoped clear operation.",
          error: {
            code: "INVALID_ARGUMENTS",
            message: "Either User ID or Tenant ID must be provided for user-scoped clear.",
          },
        };
      }

      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: `Failed to clear ${scope} preferences`,
        error: createDatabaseError(
          error,
          "PREFERENCES_CLEAR_ERROR",
          `Failed to clear ${scope} preferences`,
        ),
      };
    }
  }
}

export class MongoSystemModule extends DatabaseModule<MongoAdapterCore> implements ISystemAdapter {
  private _methods: MongoSystemMethodsBundle | null = null;

  private async _getMethods(): Promise<MongoSystemMethodsBundle> {
    if (this._methods) return this._methods;

    const SystemSettingModelLocal: Model<SystemSetting> = this.adapter._getOrCreateModel(
      "SystemSetting",
      systemSettingSchema,
    );
    const SystemPreferencesModelLocal: Model<SystemPreferencesDocument> =
      this.adapter._getOrCreateModel("SystemPreferences", systemPreferencesSchema);
    const ThemeModel: Model<Theme> = this.adapter._getOrCreateModel("system_theme", themeSchema);
    const WidgetModel: Model<Widget> = this.adapter._getOrCreateModel(
      "system_widgets",
      widgetSchema,
    );
    const TenantModel: Model<Tenant> = this.adapter._getOrCreateModel("Tenant", tenantSchema);
    const JobModel: Model<Job> = this.adapter._getOrCreateModel("svelty_jobs", jobSchema);
    const WebsiteTokenModel: Model<WebsiteToken> = this.adapter._getOrCreateModel(
      "WebsiteToken",
      websiteTokenSchema,
    );
    const VirtualFolderModel: Model<SystemVirtualFolder> = this.adapter._getOrCreateModel(
      "SystemVirtualFolder",
      systemVirtualFolderSchema,
    );
    const MediaModelLocal: Model<MediaItem> = this.adapter._getOrCreateModel("media", mediaSchema);

    const tenantRepo = new MongoCrudMethods<Tenant>(TenantModel, this.adapter);
    const jobRepo = new MongoCrudMethods<Job>(JobModel, this.adapter);

    this._methods = {
      preferences: new MongoSystemMethods(SystemPreferencesModelLocal, SystemSettingModelLocal),
      themes: new MongoThemeMethods(ThemeModel),
      virtualFolder: new MongoSystemVirtualFolderMethods(VirtualFolderModel, MediaModelLocal),
      widgets: new MongoWidgetMethods(WidgetModel),
      websiteTokens: new MongoWebsiteTokenMethods(WebsiteTokenModel, this.adapter),
      tenants: {
        create: (t) => tenantRepo.insert(t, withSystemScope("bootstrap")),
        getById: (id) =>
          tenantRepo.findOne({ _id: id } as QueryFilter<Tenant>, withSystemScope("bootstrap")),
        update: (id, d) => tenantRepo.update(id, d, withSystemScope("bootstrap")),
        delete: (id) => tenantRepo.delete(id, { ...withSystemScope("bootstrap"), permanent: true }),
        list: (o) =>
          tenantRepo.findMany((o?.filter || {}) as QueryFilter<Tenant>, {
            ...o,
            systemScope: o?.systemScope,
          }),
      },
      jobs: {
        create: (j) => jobRepo.insert(j),
        getById: (id, o) => jobRepo.findOne({ _id: id } as QueryFilter<Job>, o),
        getNextReady: (limit, options) =>
          jobRepo.findMany(
            {
              status: "pending",
              nextRunAt: { $lte: nowISODateString() },
            } as QueryFilter<Job>,
            {
              limit,
              tenantId: options?.tenantId,
              systemScope: options?.systemScope,
            },
          ),
        list: (o) => {
          // Filter parity with the SQL adapters: the interface puts `status` /
          // `taskType` at the option root, while the repository reads a query.
          // Passing the options through untouched silently dropped both filters
          // (webhook logs listed every background task, any status).
          const filter: Record<string, unknown> = o?.filter ? { ...o.filter } : {};
          if (o?.status) filter.status = o.status;
          if (o?.taskType) filter.taskType = o.taskType;
          return jobRepo.findMany(filter as QueryFilter<Job>, o);
        },
        count: (f) => {
          const { tenantId, ...filter } = f || {};
          return jobRepo.count(
            filter as QueryFilter<Job>,
            tenantId !== undefined
              ? ({ tenantId: tenantId as DatabaseId | null } satisfies BaseQueryOptions)
              : undefined,
          );
        },
        update: (id, d, o) => jobRepo.update(id, d, o),
        delete: (id, o) => jobRepo.delete(id, o),
        cleanup: async (olderThan, options) => {
          // Completed history only — see the SQL adapter parity note.
          const filter: Record<string, unknown> = {
            createdAt: { $lt: olderThan.toISOString() },
            status: "completed",
          };
          const res = await jobRepo.deleteMany(filter as QueryFilter<Job>, {
            ...options,
            permanent: true,
          });
          return res.success ? { success: true, data: res.data.deletedCount } : res;
        },
      },
    };
    return this._methods;
  }

  preferences = {
    get: async <T>(
      key: string,
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<T | null>> =>
      (await this._getMethods()).preferences.get(key, options),

    getMany: async <T>(
      keys: string[],
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<Record<string, T>>> =>
      (await this._getMethods()).preferences.getMany(keys, options),

    getByCategory: async <T>(
      category: string,
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<Record<string, T>>> =>
      (await this._getMethods()).preferences.getByCategory(category, options),

    set: async <T>(
      key: string,
      value: T,
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        category?: string;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<void>> =>
      (await this._getMethods()).preferences.set(key, value, options),

    setMany: async <T>(
      prefs: Array<{
        key: string;
        value: T;
        scope?: "user" | "system";
        userId?: DatabaseId;
        category?: string;
      }>,
      options: {
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<void>> =>
      (await this._getMethods()).preferences.setMany(prefs, options),

    delete: async (
      key: string,
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<void>> => (await this._getMethods()).preferences.delete(key, options),

    deleteMany: async (
      keys: string[],
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<void>> =>
      (await this._getMethods()).preferences.deleteMany(keys, options),

    clear: async (
      options: {
        scope?: "user" | "system";
        userId?: DatabaseId;
        tenantId?: DatabaseId | null;
      } = {},
    ): Promise<DatabaseResult<void>> => (await this._getMethods()).preferences.clear(options),
  };

  tenants = {
    create: async (tenant: EntityCreate<Tenant> & { _id?: DatabaseId }) =>
      (await this._getMethods()).tenants.create(tenant),
    getById: async (id: DatabaseId) => (await this._getMethods()).tenants.getById(id),
    update: async (id: DatabaseId, data: Partial<EntityCreate<Tenant>>) =>
      (await this._getMethods()).tenants.update(id, data),
    delete: async (id: DatabaseId) => (await this._getMethods()).tenants.delete(id),
    list: async (options?: PaginationOptions & BaseQueryOptions) =>
      (await this._getMethods()).tenants.list(options),
  };

  themes = {
    setupThemeModels: async (options?: TenantScopeInput): Promise<void> => {
      await (await this._getMethods()).themes.setupThemeModels(tenantIdOf(options));
    },
    getActive: async (options?: BaseQueryOptions): Promise<DatabaseResult<Theme | null>> =>
      (await this._getMethods()).themes.getActive(options),
    setDefault: async (
      themeId: DatabaseId,
      options?: TenantScopeInput,
    ): Promise<DatabaseResult<void>> => {
      const res = await (await this._getMethods()).themes.setDefault(themeId, tenantIdOf(options));
      return res.success ? { success: true, data: undefined } : res;
    },
    install: async (
      theme: EntityCreate<Theme>,
      _options?: BaseQueryOptions,
    ): Promise<DatabaseResult<Theme>> => (await this._getMethods()).themes.install(theme),
    uninstall: async (
      themeId: DatabaseId,
      _options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      const res = await (await this._getMethods()).themes.uninstall(themeId);
      return res.success ? { success: true, data: undefined } : res;
    },
    update: async (
      themeId: DatabaseId,
      theme: Partial<EntityCreate<Theme>>,
      options?: TenantScopeInput,
    ): Promise<DatabaseResult<Theme>> => {
      const res = await (
        await this._getMethods()
      ).themes.update(themeId, theme, tenantIdOf(options));
      if (!res.success) return res;
      if (!res.data) {
        return {
          success: false,
          message: "Theme not found",
          error: { code: "THEME_NOT_FOUND", message: "Theme not found" },
        };
      }
      return { success: true, data: res.data };
    },
    getAllThemes: async (options?: BaseQueryOptions): Promise<Theme[]> => {
      const r = await (await this._getMethods()).themes.getAllThemes(options);
      return r.success ? r.data : [];
    },
    storeThemes: async (themes: Theme[], _options?: BaseQueryOptions): Promise<void> => {
      await (await this._getMethods()).themes.storeThemes(themes);
    },
    ensure: async (theme: EntityCreate<Theme>, _options?: BaseQueryOptions): Promise<Theme> => {
      const r = await (await this._getMethods()).themes.ensure(theme);
      if (!r.success) throw r.error;
      return r.data;
    },
    getDefaultTheme: async (options?: TenantScopeInput): Promise<DatabaseResult<Theme | null>> =>
      (await this._getMethods()).themes.getDefaultTheme(
        options && typeof options === "object" ? options : { tenantId: options ?? undefined },
      ),
  };

  widgets = {
    setupWidgetModels: async (): Promise<void> => {
      logger.debug("Widget models setup (no-op for MongoDB)");
    },
    register: async (widget: EntityCreate<Widget>): Promise<DatabaseResult<Widget>> =>
      (await this._getMethods()).widgets.register(widget),
    findAll: async (): Promise<DatabaseResult<Widget[]>> =>
      (await this._getMethods()).widgets.findAll(),
    getActiveWidgets: async (): Promise<DatabaseResult<Widget[]>> =>
      (await this._getMethods()).widgets.getActiveWidgets(),
    activate: async (widgetId: DatabaseId): Promise<DatabaseResult<void>> => {
      const res = await (await this._getMethods()).widgets.activate(widgetId);
      return res.success ? { success: true, data: undefined } : res;
    },
    deactivate: async (widgetId: DatabaseId): Promise<DatabaseResult<void>> => {
      const res = await (await this._getMethods()).widgets.deactivate(widgetId);
      return res.success ? { success: true, data: undefined } : res;
    },
    update: async (
      widgetId: DatabaseId,
      widget: Partial<EntityCreate<Widget>>,
    ): Promise<DatabaseResult<Widget>> => {
      const res = await (await this._getMethods()).widgets.update(widgetId, widget);
      if (!res.success) return res;
      if (!res.data) {
        return {
          success: false,
          message: "Widget not found",
          error: { code: "NOT_FOUND", message: "Widget not found" },
        };
      }
      return { success: true, data: res.data };
    },
    delete: async (widgetId: DatabaseId): Promise<DatabaseResult<void>> => {
      const res = await (await this._getMethods()).widgets.delete(widgetId);
      return res.success ? { success: true, data: undefined } : res;
    },
  };

  jobs = {
    create: async (job: EntityCreate<Job>) => (await this._getMethods()).jobs.create(job),
    getById: async (id: DatabaseId, options?: BaseQueryOptions) =>
      (await this._getMethods()).jobs.getById(id, options),
    getNextReady: async (limit?: number, options?: BaseQueryOptions) =>
      (await this._getMethods()).jobs.getNextReady(limit, options),
    list: async (
      options?: PaginationOptions & BaseQueryOptions & { status?: string; taskType?: string },
    ) => (await this._getMethods()).jobs.list(options),
    count: async (filter?: Record<string, unknown>) =>
      (await this._getMethods()).jobs.count(filter),
    update: async (
      id: DatabaseId,
      data: Partial<EntityCreate<Job>>,
      options?: BaseQueryOptions & { filter?: Record<string, unknown> },
    ) => (await this._getMethods()).jobs.update(id, data, options),
    delete: async (id: DatabaseId, options?: BaseQueryOptions) =>
      (await this._getMethods()).jobs.delete(id, options),
    cleanup: async (olderThan: Date, options?: BaseQueryOptions) =>
      (await this._getMethods()).jobs.cleanup(olderThan, options),
  };

  virtualFolder = {
    create: async (folder: EntityCreate<SystemVirtualFolder>, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.create(folder, tenantIdOf(tenantId)),
    getById: async (id: DatabaseId, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.getById(id, tenantIdOf(tenantId)),
    getByParentId: async (parentId: DatabaseId | null, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.getByParentId(parentId, tenantIdOf(tenantId)),
    getAll: async (tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.getAll(tenantIdOf(tenantId)),
    update: async (
      id: DatabaseId,
      data: Partial<SystemVirtualFolder>,
      tenantId?: TenantScopeInput,
    ) => (await this._getMethods()).virtualFolder.update(id, data, tenantIdOf(tenantId)),
    addToFolder: async (contentId: DatabaseId, path: string, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.addToFolder(contentId, path, tenantIdOf(tenantId)),
    getContents: async (path: string, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.getContents(path, tenantIdOf(tenantId)),
    ensure: async (folder: EntityCreate<SystemVirtualFolder>, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.ensure(folder, tenantIdOf(tenantId)),
    delete: async (id: DatabaseId, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.delete(id, tenantIdOf(tenantId)),
    exists: async (path: string, tenantId?: TenantScopeInput) =>
      (await this._getMethods()).virtualFolder.exists(path, tenantIdOf(tenantId)),
  };

  websiteTokens = {
    create: async (token: Omit<WebsiteToken, "_id" | "createdAt">, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.create(token, tenantIdOf(options) ?? undefined),
    getAll: async (
      options: BaseQueryOptions & {
        limit?: number;
        skip?: number;
        sort?: string;
        order?: string;
        filter?: Record<string, unknown>;
      } = {},
      tenantId?: TenantScopeInput,
    ) =>
      (await this._getMethods()).websiteTokens.getAll(
        options,
        tenantIdOf(tenantId ?? options) ?? undefined,
      ),
    getByName: async (name: string, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.getByName(name, tenantIdOf(options) ?? undefined),
    getByToken: async (token: string, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.getByToken(token, tenantIdOf(options) ?? undefined),
    getByTokenHash: async (tokenHash: string, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.getByTokenHash(
        tokenHash,
        tenantIdOf(options) ?? undefined,
      ),
    getById: async (id: DatabaseId, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.getById(id, tenantIdOf(options) ?? undefined),
    delete: async (id: DatabaseId, options?: TenantScopeInput) =>
      (await this._getMethods()).websiteTokens.delete(id, tenantIdOf(options) ?? undefined),
  };

  public readonly health = {
    getUpdateStatus: async (): Promise<
      DatabaseResult<{ updateAvailable: boolean; latestVersion?: string }>
    > => {
      return {
        success: true,
        data: {
          updateAvailable: false,
        },
      };
    },
  };
}
