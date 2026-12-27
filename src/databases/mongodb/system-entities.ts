/**
 * @file src/databases/mongodb/system-entities.ts
 * @description Consolidated MongoDB schemas, models, and method classes for
 * system entities: Virtual Folders, Widgets, Website Tokens, and Themes.
 *
 * Features:
 * - Virtual folder hierarchy, ordering, and cascade deletion
 * - Widget registration, activation, instance updates, and caching
 * - Website token hashing, tenant-scoped CRUD, and lookup
 * - Theme storage, active/default flags, and tenant-scoped caching
 */

import { cacheService } from "@src/databases/cache/cache-service";
import type { WebsiteToken } from "@src/content/types";
import type {
  BaseQueryOptions,
  DatabaseId,
  DatabaseResult,
  MediaItem,
  QueryFilter,
  SystemVirtualFolder,
  Theme,
  Widget,
} from "@src/databases/db-interface";
import { withSystemScope, type SystemTenantScope } from "@src/databases/system-tenant-scope";
import { hashCredentialSha256Hex } from "@src/utils/security/credential-hash";
import { assertTenantContext } from "@src/utils/security/safe-query";
import { nowISODateString, toISOString } from "@utils/date";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import mongoose, { Schema, type Model } from "mongoose";
import { MongoCrudMethods } from "./crud-module";
import { MediaModel } from "./media-module";
import {
  CacheCategory,
  createDatabaseError,
  generateId,
  invalidateCategoryCache,
  invalidateCollectionCache,
  withCache,
} from "./mongodb-utils";

// ─── System Virtual Folders ───────────────────────────────────────────────────
const systemVirtualFolderSchema = new Schema<SystemVirtualFolder>(
  {
    _id: { type: String, required: true, default: () => generateId() },
    name: { type: String, required: true },
    path: { type: String, required: true, unique: true },
    parentId: { type: String, ref: "SystemVirtualFolder" },
    icon: { type: String, default: "bi:folder" },
    order: { type: Number, default: 0 },
    type: { type: String, enum: ["folder", "collection"], required: true },
    tenantId: { type: String, index: true },
    metadata: Schema.Types.Mixed,
    createdAt: { type: String, default: () => nowISODateString() },
    updatedAt: { type: String, default: () => nowISODateString() },
  },
  {
    timestamps: true,
    collection: "system_virtual_folders",
    strict: true,
    _id: false,
    statics: {
      async createVirtualFolder(
        folder: SystemVirtualFolder,
      ): Promise<DatabaseResult<SystemVirtualFolder>> {
        try {
          const existingFolder = await this.findOne({
            path: folder.path ?? `/${folder.name}`,
          });
          if (existingFolder) {
            const message = "Folder with this path already exists";
            return {
              success: false,
              message,
              error: {
                code: "VIRTUAL_FOLDER_DUPLICATE",
                message,
                details: { path: folder.path ?? `/${folder.name}` },
              },
            };
          }

          const newFolder = new this({
            ...folder,
            _id: folder._id,
            path: folder.path ?? `/${folder.name}`,
            type: "folder",
          });
          await newFolder.save();
          return { success: true, data: newFolder };
        } catch (error: any) {
          if (error?.code === 11_000) {
            const message = "Folder with this path already exists";
            return {
              success: false,
              message,
              error: {
                code: "VIRTUAL_FOLDER_DUPLICATE",
                message,
                details: { path: folder.path ?? `/${folder.name}` },
              },
            };
          }

          const message = "Failed to create virtual folder";
          logger.error(`Error creating virtual folder: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_CREATE_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async getAllVirtualFolders(): Promise<DatabaseResult<SystemVirtualFolder[]>> {
        try {
          const folders = await this.find().sort({ order: 1, name: 1 });
          return { success: true, data: folders };
        } catch (error) {
          const message = "Failed to fetch virtual folders";
          logger.error(`Error fetching virtual folders: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_FETCH_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async getVirtualFolderByPath(
        path: string,
      ): Promise<DatabaseResult<SystemVirtualFolder | null>> {
        try {
          const folder = await this.findOne({ path });
          return { success: true, data: folder };
        } catch (error) {
          const message = "Failed to fetch virtual folder";
          logger.error(`Error fetching virtual folder: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_FETCH_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async getVirtualFolderChildren(
        parentId: string,
      ): Promise<DatabaseResult<SystemVirtualFolder[]>> {
        try {
          const folders = await this.find({ parentId } as any).sort({
            order: 1,
            name: 1,
          });
          return { success: true, data: folders };
        } catch (error) {
          const message = "Failed to fetch child virtual folders";
          logger.error(`Error fetching child virtual folders: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_FETCH_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async bulkUpdateFolderOrder(
        updates: Array<{ id: string; order: number }>,
      ): Promise<DatabaseResult<void>> {
        try {
          const bulkOps = updates.map((update) => ({
            updateOne: {
              filter: { _id: update.id },
              update: { $set: { order: update.order } },
            },
          }));

          await this.bulkWrite(bulkOps as any, { ordered: false });
          return { success: true, data: undefined };
        } catch (error) {
          const message = "Failed to update folder order";
          logger.error(`Error updating folder order: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_UPDATE_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async exists(path: string): Promise<DatabaseResult<boolean>> {
        try {
          const count = await this.countDocuments({ path });
          return { success: true, data: count > 0 };
        } catch (error) {
          const message = "Failed to check folder existence";
          logger.error(`Error checking folder existence: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_EXISTS_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async updateVirtualFolder(
        id: string,
        update: Partial<SystemVirtualFolder>,
      ): Promise<DatabaseResult<SystemVirtualFolder | null>> {
        try {
          const folder = await this.findByIdAndUpdate(id, update, {
            new: true,
          });
          return { success: true, data: folder };
        } catch (error) {
          const message = "Failed to update virtual folder";
          logger.error(`Error updating virtual folder: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_UPDATE_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },

      async deleteVirtualFolder(id: string): Promise<DatabaseResult<void>> {
        try {
          await this.deleteMany({
            $or: [{ _id: id }, { parentId: id }],
          } as any);
          return { success: true, data: undefined };
        } catch (error) {
          const message = "Failed to delete virtual folder";
          logger.error(`Error deleting virtual folder: ${getErrorMessage(error)}`);
          return {
            success: false,
            message,
            error: {
              code: "VIRTUAL_FOLDER_DELETE_FAILED",
              message: getErrorMessage(error),
            },
          };
        }
      },
    },
  },
);

const SystemVirtualFolderModel =
  (mongoose.models?.SystemVirtualFolder as Model<SystemVirtualFolder> | undefined) ||
  mongoose.model<SystemVirtualFolder>("SystemVirtualFolder", systemVirtualFolderSchema);

export class MongoSystemVirtualFolderMethods {
  constructor(
    private readonly folderModel: Model<SystemVirtualFolder> = SystemVirtualFolderModel,
    private readonly mediaModel: Model<MediaItem> = MediaModel,
  ) {}

  async create(
    folder: Omit<SystemVirtualFolder, "_id" | "createdAt" | "updatedAt">,
    tenantId?: string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder>> {
    try {
      const ID = generateId();
      const newFolder = new this.folderModel({
        ...folder,
        _id: ID,
        ...(tenantId && { tenantId }),
      });
      const savedFolder = await newFolder.save();
      return { success: true, data: savedFolder.toObject() };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_CREATE_ERROR",
          "Failed to create virtual folder",
        ),
        message: "Failed to create virtual folder",
      };
    }
  }

  async ensure(
    folder: Omit<SystemVirtualFolder, "_id" | "createdAt" | "updatedAt">,
    tenantId?: string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder>> {
    try {
      const query: any = { path: folder.path };
      if (tenantId) query.tenantId = tenantId;

      const result = await this.folderModel
        .findOneAndUpdate(
          query,
          {
            $setOnInsert: {
              ...folder,
              _id: generateId(),
              ...(tenantId && { tenantId }),
            },
          },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
        )
        .lean()
        .exec();

      return { success: true, data: result as SystemVirtualFolder };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_ENSURE_ERROR",
          "Failed to ensure virtual folder",
        ),
        message: "Failed to ensure virtual folder",
      };
    }
  }

  async getById(
    folderId: DatabaseId,
    tenantId?: string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder | null>> {
    try {
      const query: any = { _id: folderId };
      if (tenantId) query.tenantId = tenantId;
      const folder = await this.folderModel.findOne(query).lean().exec();
      return { success: true, data: folder as SystemVirtualFolder | null };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_GET_ERROR",
          "Failed to get virtual folder by ID",
        ),
        message: "Failed to get virtual folder by ID",
      };
    }
  }

  async getByParentId(
    parentId: DatabaseId | null,
    tenantId?: string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder[]>> {
    try {
      const query: any = { parentId: parentId ?? null };
      if (tenantId) query.tenantId = tenantId;
      const folders = await this.folderModel.find(query).lean().exec();
      return { success: true, data: folders as SystemVirtualFolder[] };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_GET_ERROR",
          "Failed to get virtual folders by parent ID",
        ),
        message: "Failed to get virtual folders by parent ID",
      };
    }
  }

  async getAll(
    options?: BaseQueryOptions | string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder[]>> {
    try {
      // 🔗 ADAPTER PARITY: the SQL adapters take `BaseQueryOptions`
      // (`getAll({ tenantId })`), while this method historically took a bare
      // tenant id. Passing the options object straight into the mongoose query
      // made it cast `{ tenantId: null }` into the String-typed `tenantId` path
      // and answer 400 (cast error) — invisible until the suite ran on MongoDB.
      // Accept both shapes; a null/absent tenant means "global".
      const tenantId =
        typeof options === "string"
          ? options
          : ((options as BaseQueryOptions | null)?.tenantId ?? null);
      const query: any = {};
      if (tenantId) query.tenantId = tenantId;
      const folders = await this.folderModel.find(query).lean().exec();
      return { success: true, data: folders as SystemVirtualFolder[] };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_GET_ERROR",
          "Failed to get all virtual folders",
        ),
        message: "Failed to get all virtual folders",
      };
    }
  }

  async update(
    folderId: DatabaseId,
    updateData: Partial<SystemVirtualFolder>,
    tenantId?: string | null,
  ): Promise<DatabaseResult<SystemVirtualFolder>> {
    try {
      const query: any = { _id: folderId };
      if (tenantId) query.tenantId = tenantId;

      const updatedFolder = await this.folderModel
        .findOneAndUpdate(query, { $set: updateData }, { returnDocument: "after" })
        .lean()
        .exec();
      if (!updatedFolder) {
        return {
          success: false,
          error: {
            code: "NOT_FOUND",
            message: "Folder not found or access denied",
          },
          message: "Folder not found",
        };
      }
      return { success: true, data: updatedFolder as SystemVirtualFolder };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_UPDATE_ERROR",
          "Failed to update virtual folder",
        ),
        message: "Failed to update virtual folder",
      };
    }
  }

  async addToFolder(
    contentId: DatabaseId,
    folderPath: string,
    tenantId?: string | null,
  ): Promise<DatabaseResult<void>> {
    try {
      const query: any = { path: folderPath };
      if (tenantId) query.tenantId = tenantId;

      const folderRes = await this.folderModel
        .findOne(query, {
          _id: 1,
        })
        .lean()
        .exec();
      if (!folderRes) {
        return {
          success: false,
          error: { code: "NOT_FOUND", message: "Target folder not found" },
          message: "Folder not found",
        };
      }
      const foundFolderId = folderRes._id;

      const folderCheckResult = await this.getById(foundFolderId, tenantId);
      if (!folderCheckResult.success || !folderCheckResult.data) {
        return {
          success: false,
          error: {
            code: "FOLDER_DELETED",
            message: "Target folder was deleted after lookup.",
          },
          message: "Target folder no longer exists.",
        };
      }

      const updateQuery: any = { _id: contentId };
      if (tenantId) updateQuery.tenantId = tenantId;
      const result = await this.mediaModel.updateOne(updateQuery, {
        $set: { folderId: foundFolderId },
      });

      if (result.matchedCount === 0) {
        return {
          success: false,
          error: {
            code: "NOT_FOUND",
            message: "Media item not found or access denied",
          },
          message: "Media item not found",
        };
      }

      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_ADD_ERROR",
          "Failed to add content to virtual folder",
        ),
        message: "Failed to add content to virtual folder",
      };
    }
  }

  async getContents(
    folderPath: string,
    tenantId?: string | null,
  ): Promise<DatabaseResult<{ folders: SystemVirtualFolder[]; files: MediaItem[] }>> {
    try {
      const query: any = { path: folderPath };
      if (tenantId) query.tenantId = tenantId;
      const folder = await this.folderModel.findOne(query).lean().exec();

      if (!folder) {
        return {
          success: false,
          error: {
            code: "NOT_FOUND",
            message: `Folder at path "${folderPath}" not found`,
          },
          message: "Folder not found",
        };
      }

      const subQuery: any = { parentId: folder._id };
      if (tenantId) subQuery.tenantId = tenantId;
      const fileQuery: any = { folderId: folder._id };
      if (tenantId) fileQuery.tenantId = tenantId;

      const [subfolders, files] = await Promise.all([
        this.folderModel.find(subQuery).lean().exec(),
        // Bind to the adapter's connection: the module-level `MediaModel` lives on
        // the default mongoose connection, which is not connected in this process
        // (`bufferCommands = false`) — the cast/connect error surfaced only on Mongo.
        this.mediaModel.find(fileQuery).lean().exec(),
      ]);

      return {
        success: true,
        data: {
          folders: subfolders as SystemVirtualFolder[],
          files: files as MediaItem[],
        },
      };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_CONTENTS_ERROR",
          "Failed to get virtual folder contents",
        ),
        message: "Failed to get virtual folder contents",
      };
    }
  }

  async delete(folderId: DatabaseId, tenantId?: string | null): Promise<DatabaseResult<void>> {
    try {
      const query: any = { _id: folderId };
      if (tenantId) query.tenantId = tenantId;

      const folderToDelete = await this.folderModel.findOne(query).lean().exec();
      if (!folderToDelete) {
        return {
          success: false,
          message: "Folder not found or access denied",
          error: { code: "NOT_FOUND", message: "Folder not found" },
        };
      }

      await this._cascadeDelete(folderId, tenantId);
      await this.folderModel.deleteOne(query).exec();
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_DELETE_ERROR",
          "Failed to delete virtual folder",
        ),
        message: "Failed to delete virtual folder",
      };
    }
  }

  private async _cascadeDelete(folderId: DatabaseId, tenantId?: string | null): Promise<void> {
    const subQuery: any = { parentId: folderId };
    if (tenantId) subQuery.tenantId = tenantId;
    const subfolders = await this.folderModel.find(subQuery, { _id: 1 }).lean().exec();

    for (const sub of subfolders) {
      await this.delete(sub._id, tenantId);
    }

    const mediaQuery: any = { folderId };
    if (tenantId) mediaQuery.tenantId = tenantId;
    await this.mediaModel.updateMany(mediaQuery, { $set: { folderId: null } });
  }

  async exists(path: string, tenantId?: string | null): Promise<DatabaseResult<boolean>> {
    try {
      const query: any = { path };
      if (tenantId) query.tenantId = tenantId;
      const doc = await this.folderModel.findOne(query, { _id: 1 }).lean().exec();
      return { success: true, data: !!doc };
    } catch (error) {
      return {
        success: false,
        error: createDatabaseError(
          error,
          "VIRTUAL_FOLDER_EXISTS_ERROR",
          "Failed to check if virtual folder exists",
        ),
        message: "Failed to check if virtual folder exists",
      };
    }
  }
}

// ─── Widgets ──────────────────────────────────────────────────────────────────
// System Logger

// Widget schema
export const widgetSchema = new Schema<Widget>(
  {
    _id: { type: String, required: true, default: () => generateId() }, // UUID primary key
    name: { type: String, required: true, unique: true }, // Unique name for the widget
    isActive: { type: Boolean, default: false }, // Whether the widget is globally active
    instances: {
      type: Schema.Types.Mixed, // Structured configurations (supports atomic updates via dot notation)
      default: {},
    },
    dependencies: [String], // Widget identifiers of dependencies
    createdAt: { type: String, default: () => nowISODateString() },
    updatedAt: { type: String, default: () => nowISODateString() },
  },
  {
    timestamps: true,
    collection: "system_widgets",
    strict: true, // Enforce strict schema validation
    _id: false, // Disable Mongoose auto-ObjectId generation
  },
);

// --- Indexes ---
// Compound indexes for common query patterns
widgetSchema.index({ isActive: 1, name: 1 }); // Active widget lookup
// Note: Unique index on 'name' is already created by the 'unique: true' field option (line 20)
widgetSchema.index({ isActive: 1, updatedAt: -1 }); // Recently modified active widgets

// Static methods
widgetSchema.statics = {
  // Get all widgets.
  async getAllWidgets(): Promise<DatabaseResult<Widget[]>> {
    try {
      const widgets = await this.find().lean().exec();
      return { success: true, data: widgets };
    } catch (error) {
      const err = error as Error;
      const message = "Failed to fetch widgets";
      logger.error(`Error fetching all widgets: ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "WIDGET_FETCH_ERROR", message },
      };
    }
  },

  // Get active widgets.
  async getActiveWidgets(): Promise<DatabaseResult<string[]>> {
    try {
      const widgets = await this.find({ isActive: true }, "name").lean().exec();
      const activeWidgetNames = widgets.map((widget: Widget) => widget.name);
      return { success: true, data: activeWidgetNames };
    } catch (error) {
      const err = error as Error;
      const message = "Failed to fetch active widgets";
      logger.error(`Error fetching active widgets: ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "ACTIVE_WIDGETS_FETCH_ERROR", message },
      };
    }
  },

  // Activate a widget by its name
  async activateWidget(widgetName: string): Promise<DatabaseResult<void>> {
    try {
      // Check if widget exists first
      const widget = await this.findOne({ name: widgetName }).exec();
      if (!widget) {
        const message = `Widget "${widgetName}" not found in database.`;
        return {
          success: false,
          message,
          error: { code: "WIDGET_NOT_FOUND", message },
        };
      }

      // If already active, return success (idempotent operation)
      if (widget.isActive) {
        logger.info(`Widget "${widgetName}" is already active.`);
        return { success: true, data: undefined };
      }

      // Activate the widget
      await this.updateOne(
        { name: widgetName },
        { $set: { isActive: true, updatedAt: nowISODateString() } },
      ).exec();
      logger.info(`Widget "${widgetName}" activated successfully.`);
      return { success: true, data: undefined };
    } catch (error) {
      const err = error as Error;
      const message = `Failed to activate widget "${widgetName}"`;
      logger.error(`Error activating widget "${widgetName}": ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "WIDGET_ACTIVATION_ERROR", message },
      };
    }
  },

  // Deactivate a widget by its name
  async deactivateWidget(widgetName: string): Promise<DatabaseResult<void>> {
    try {
      // Check if widget exists first
      const widget = await this.findOne({ name: widgetName }).exec();
      if (!widget) {
        const message = `Widget "${widgetName}" not found in database.`;
        return {
          success: false,
          message,
          error: { code: "WIDGET_NOT_FOUND", message },
        };
      }

      // If already inactive, return success (idempotent operation)
      if (!widget.isActive) {
        logger.info(`Widget "${widgetName}" is already inactive.`);
        return { success: true, data: undefined };
      }

      // Deactivate the widget
      await this.updateOne(
        { name: widgetName },
        { $set: { isActive: false, updatedAt: nowISODateString() } },
      ).exec();
      logger.info(`Widget "${widgetName}" deactivated successfully.`);
      return { success: true, data: undefined };
    } catch (error) {
      const err = error as Error;
      const message = `Failed to deactivate widget "${widgetName}"`;
      logger.error(`Error deactivating widget "${widgetName}": ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "WIDGET_DEACTIVATION_ERROR", message },
      };
    }
  },

  // Update a widget's configuration
  async updateWidget(
    widgetName: string,
    updateData: Partial<Widget>,
  ): Promise<DatabaseResult<void>> {
    try {
      const result = await this.updateOne(
        { name: widgetName },
        { $set: { ...updateData, updatedAt: nowISODateString() } },
      ).exec();
      if (result.modifiedCount === 0) {
        const message = `Widget "${widgetName}" not found or no changes applied.`;
        return {
          success: false,
          message,
          error: { code: "WIDGET_NOT_FOUND", message },
        };
      }
      logger.info(`Widget "${widgetName}" updated successfully.`);
      return { success: true, data: undefined };
    } catch (error) {
      const err = error as Error;
      const message = `Failed to update widget "${widgetName}"`;
      logger.error(`Error updating widget "${widgetName}": ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "WIDGET_UPDATE_ERROR", message },
      };
    }
  },

  // Atomically update a specific widget instance configuration
  // Example: updateWidgetInstance('myWidget', 'dashboard-header', { color: 'blue', size: 'large' })
  async updateWidgetInstance(
    widgetName: string,
    instanceId: string,
    instanceConfig: Record<string, unknown>,
  ): Promise<DatabaseResult<void>> {
    try {
      // Use dot notation to atomically update a specific instance without fetching/parsing/writing
      // This prevents race conditions and is much more efficient
      const result = await this.updateOne(
        { name: widgetName },
        {
          $set: {
            [`instances.${instanceId}`]: instanceConfig,
            updatedAt: nowISODateString(),
          },
        },
      ).exec();

      if (result.matchedCount === 0) {
        const message = `Widget "${widgetName}" not found.`;
        return {
          success: false,
          message,
          error: { code: "WIDGET_NOT_FOUND", message },
        };
      }

      logger.info(`Widget "${widgetName}" instance "${instanceId}" updated successfully.`);
      return { success: true, data: undefined };
    } catch (error) {
      const err = error as Error;
      const message = `Failed to update widget instance "${instanceId}" for widget "${widgetName}"`;
      logger.error(`Error updating widget instance: ${err.message}`);
      return {
        success: false,
        message,
        error: { code: "WIDGET_INSTANCE_UPDATE_ERROR", message },
      };
    }
  },
};

// Register the Widget model
if (!mongoose.models?.Widget) {
  mongoose.model<Widget>("Widget", widgetSchema);
}

// --- Merged from widget.ts (model + statics) into methods for file reduction pilot ---

/**
 * @file src/databases/mongodb/methods/widget-methods.ts
 * @description Widget registration and management for the MongoDB adapter.
 * Provides methods to create, read, update, and delete widgets,
 * as well as activate/deactivate them.
 */

// Define the model type for dependency injection.
type WidgetModelType = Model<Widget>;

export class MongoWidgetMethods {
  private readonly widgetModel: WidgetModelType;

  /**
   * Constructs the MongoWidgetMethods instance with an injected model.
   * @param {WidgetModelType} widgetModel - The Mongoose model for widgets.
   */
  constructor(widgetModel: WidgetModelType) {
    this.widgetModel = widgetModel;
    logger.trace("MongoWidgetMethods initialized.");
  }

  /**
   * Registers (creates) a new widget in the database.
   */
  async register(
    widgetData: Omit<Widget, "_id" | "createdAt" | "updatedAt">,
  ): Promise<DatabaseResult<Widget>> {
    try {
      const widgetWithId = {
        ...widgetData,
        _id: generateId(),
      };

      const { ...logData } = widgetWithId as any;
      if (logData.config) logData.config = "[REDACTED]";

      logger.debug(`[WidgetMethods] Registering widget "${widgetData.name}" to database`, {
        widgetId: widgetWithId._id,
        collection: this.widgetModel.collection.name,
        widgetData: logData,
      });

      const newWidget = new this.widgetModel(widgetWithId);
      const savedWidget = await newWidget.save();
      const result = savedWidget.toObject();

      logger.debug(`[WidgetMethods] Widget "${widgetData.name}" saved successfully`, {
        widgetId: result._id,
        isActive: result.isActive,
        collection: this.widgetModel.collection.name,
      });

      return { success: true, data: result as Widget };
    } catch (error: any) {
      logger.error(`[WidgetMethods] Failed to register widget "${widgetData.name}"`, {
        error: error.message,
        collection: this.widgetModel.collection.name,
      });
      return {
        success: false,
        message: "Failed to register widget",
        error: createDatabaseError(error, "WIDGET_REGISTER_FAILED", "Failed to register widget"),
      };
    }
  }

  /**
   * Finds a single widget by its ID.
   */
  async findById(widgetId: DatabaseId): Promise<DatabaseResult<Widget | null>> {
    const cacheKey = `widget:id:${widgetId}`;
    try {
      return await withCache(
        cacheKey,
        async () => {
          const result = await this.widgetModel.findById(widgetId).lean().exec();
          if (!result) {
            throw { code: "NOT_FOUND", message: "Widget not found" };
          }
          return {
            success: true,
            data: result,
          } as DatabaseResult<Widget | null>;
        },
        { category: CacheCategory.WIDGET },
      );
    } catch (error: any) {
      if (error.code === "NOT_FOUND") {
        return { success: true, data: null };
      }
      return {
        success: false,
        message: "Failed to find widget",
        error: createDatabaseError(error, "WIDGET_FETCH_FAILED", "Failed to find widget"),
      };
    }
  }

  /**
   * Activates a widget, setting its `isActive` flag to true.
   */
  async activate(widgetId: DatabaseId): Promise<DatabaseResult<Widget | null>> {
    try {
      const result = await this.widgetModel
        .findByIdAndUpdate(widgetId, { $set: { isActive: true } } as any, {
          returnDocument: "after",
        })
        .lean()
        .exec();

      if (!result) {
        return {
          success: false,
          message: "Widget not found",
          error: { code: "NOT_FOUND", message: "Widget not found" },
        };
      }

      const tenantId = (result as any).tenantId || null;
      await Promise.all([
        invalidateCollectionCache(`widget:id:${widgetId}`),
        cacheService.delete(`widget:active:${tenantId || "global"}`),
        invalidateCategoryCache(CacheCategory.WIDGET, tenantId),
      ]);

      return { success: true, data: result as Widget };
    } catch (error) {
      return {
        success: false,
        message: "Failed to activate widget",
        error: createDatabaseError(error, "WIDGET_UPDATE_FAILED", "Failed to activate widget"),
      };
    }
  }

  /**
   * Deactivates a widget, setting its `isActive` flag to false.
   */
  async deactivate(widgetId: DatabaseId): Promise<DatabaseResult<Widget | null>> {
    try {
      const result = await this.widgetModel
        .findByIdAndUpdate(widgetId, { $set: { isActive: false } } as any, {
          returnDocument: "after",
        })
        .lean()
        .exec();

      if (!result) {
        return {
          success: false,
          message: "Widget not found",
          error: { code: "NOT_FOUND", message: "Widget not found" },
        };
      }

      const tenantId = (result as any).tenantId || null;
      await Promise.all([
        invalidateCollectionCache(`widget:id:${widgetId}`),
        cacheService.delete(`widget:active:${tenantId || "global"}`),
        invalidateCategoryCache(CacheCategory.WIDGET, tenantId),
      ]);

      return { success: true, data: result as Widget };
    } catch (error) {
      return {
        success: false,
        message: "Failed to deactivate widget",
        error: createDatabaseError(error, "WIDGET_UPDATE_FAILED", "Failed to deactivate widget"),
      };
    }
  }

  /**
   * Updates an existing widget with new data.
   */
  async update(
    widgetId: DatabaseId,
    widgetData: Partial<Omit<Widget, "_id">>,
  ): Promise<DatabaseResult<Widget | null>> {
    try {
      logger.debug("[widget-methods.update] Starting update", {
        widgetId,
        collection: this.widgetModel.collection.name,
      });

      const result = await this.widgetModel
        .findByIdAndUpdate(widgetId, { $set: widgetData } as any, {
          returnDocument: "after",
        })
        .lean()
        .exec();

      if (!result) {
        return {
          success: false,
          message: "Widget not found",
          error: { code: "NOT_FOUND", message: "Widget not found" },
        };
      }

      const tenantId = (result as any).tenantId || null;
      await Promise.all([
        invalidateCollectionCache(`widget:id:${widgetId}`),
        cacheService.delete(`widget:active:${tenantId || "global"}`),
        invalidateCategoryCache(CacheCategory.WIDGET, tenantId),
      ]);
      return { success: true, data: result as Widget };
    } catch (error: any) {
      logger.error("[widget-methods.update] Update failed", {
        widgetId,
        error: error.message,
      });
      return {
        success: false,
        message: "Failed to update widget",
        error: createDatabaseError(error, "WIDGET_UPDATE_FAILED", "Failed to update widget"),
      };
    }
  }

  /**
   * Deletes a widget from the database.
   */
  async delete(widgetId: DatabaseId): Promise<DatabaseResult<boolean>> {
    try {
      const doc = await this.widgetModel.findById(widgetId).lean().exec();
      const result = await this.widgetModel.findByIdAndDelete(widgetId).exec();

      if (doc) {
        const tenantId = (doc as any).tenantId || null;
        await Promise.all([
          invalidateCollectionCache(`widget:id:${widgetId}`),
          invalidateCategoryCache(CacheCategory.WIDGET, tenantId),
        ]);
      }

      return { success: true, data: !!result };
    } catch (error) {
      return {
        success: false,
        message: "Failed to delete widget",
        error: createDatabaseError(error, "WIDGET_DELETE_FAILED", "Failed to delete widget"),
      };
    }
  }

  /**
   * Retrieves all widgets from the database.
   */
  async findAll(): Promise<DatabaseResult<Widget[]>> {
    try {
      const widgets = await this.widgetModel.find().lean().exec();
      return { success: true, data: widgets as Widget[] };
    } catch (error) {
      return {
        success: false,
        message: "Failed to get all widgets",
        error: createDatabaseError(error, "WIDGET_FETCH_ALL_FAILED", "Failed to get all widgets"),
      };
    }
  }

  /**
   * Retrieves all active widgets from the database.
   */
  async findAllActive(tenantId?: string | null): Promise<DatabaseResult<Widget[]>> {
    const queryTenantId = tenantId || null;
    try {
      return await withCache(
        `widget:active:${queryTenantId || "global"}`,
        async () => {
          const widgets = await this.widgetModel
            .find({ isActive: true, tenantId: queryTenantId } as any)
            .lean()
            .exec();

          return { success: true, data: widgets } as DatabaseResult<Widget[]>;
        },
        { category: CacheCategory.WIDGET, tenantId: queryTenantId },
      );
    } catch (error: any) {
      return {
        success: false,
        message: "Failed to get active widgets",
        error: createDatabaseError(
          error,
          "WIDGET_FETCH_ACTIVE_FAILED",
          "Failed to get active widgets",
        ),
      };
    }
  }

  /**
   * Alias for findAllActive, required by db-interface.ts
   */
  async getActiveWidgets(): Promise<DatabaseResult<Widget[]>> {
    return this.findAllActive();
  }
}

// ─── Website Tokens ───────────────────────────────────────────────────────────
const websiteTokenSchema = new Schema<WebsiteToken>(
  {
    _id: { type: String, required: true, default: () => generateId() },
    name: { type: String, required: true },
    token: { type: String, required: true, unique: true },
    createdAt: { type: String, default: () => nowISODateString() },
    updatedAt: { type: String, default: () => nowISODateString() },
    createdBy: { type: String, required: true },
    permissions: { type: [String], default: [] },
    expiresAt: { type: String, required: false },
    tenantId: { type: String, index: true },
    isDeleted: { type: Boolean, default: false },
  },
  {
    collection: "system_website_tokens",
    strict: true,
  },
);

websiteTokenSchema.index({ createdBy: 1 });
websiteTokenSchema.index({ tenantId: 1, name: 1 });
websiteTokenSchema.index({ token: 1, tenantId: 1 });

if (!mongoose.models?.WebsiteToken) {
  mongoose.model<WebsiteToken>("WebsiteToken", websiteTokenSchema);
}

export class MongoWebsiteTokenMethods {
  private readonly crud: MongoCrudMethods<WebsiteToken>;

  constructor(websiteTokenModel: Model<WebsiteToken>, adapter: any) {
    this.crud = new MongoCrudMethods(websiteTokenModel, adapter);
  }

  private _tenantOpts(tenantId?: string, credentialLookup = false) {
    return {
      ...(tenantId ? { tenantId: tenantId as DatabaseId } : {}),
      ...(credentialLookup && !tenantId ? withSystemScope("bootstrap") : {}),
    };
  }

  async create(
    tokenData: Omit<WebsiteToken, "_id" | "createdAt" | "updatedAt" | "tenantId">,
    tenantId?: string,
  ): Promise<DatabaseResult<WebsiteToken>> {
    try {
      const originalToken = tokenData.token;
      const hashedToken = await hashCredentialSha256Hex(originalToken);

      const secureToken: Record<string, unknown> = {
        ...tokenData,
        token: hashedToken,
        isDeleted: false,
      };
      if (tenantId) {
        secureToken.tenantId = tenantId as DatabaseId;
      }

      const result = await this.crud.insert(
        secureToken as unknown as WebsiteToken,
        tenantId ? { tenantId: tenantId as DatabaseId } : {},
      );

      if (result.success && result.data) {
        result.data = { ...result.data, token: originalToken };
      }

      return result;
    } catch (error: any) {
      return {
        success: false,
        message: "Failed to create website token",
        error: createDatabaseError(error, "TOKEN_CREATE_FAILED", error.message),
      };
    }
  }

  async getAll(
    options: {
      limit?: number;
      skip?: number;
      sort?: string;
      order?: string;
      filter?: Record<string, unknown>;
    },
    tenantId?: string,
  ): Promise<DatabaseResult<{ data: WebsiteToken[]; total: number }>> {
    try {
      const allowedFilters = ["name", "isActive"];
      const sanitizedFilter: Record<string, unknown> = {};

      if (options.filter) {
        for (const [key, value] of Object.entries(options.filter)) {
          if (allowedFilters.includes(key)) {
            sanitizedFilter[key] = value;
          }
        }
      }

      // Mongoose sort: 1 | -1 (not "asc"/"desc")
      const sort: Record<string, 1 | -1> =
        options.sort && options.order
          ? { [options.sort]: options.order === "desc" ? -1 : 1 }
          : { createdAt: -1 };

      // 🚀 findPage: limit+1 hasMore path + parallel exact total (count is L1-cached)
      const pageRes = await this.crud.findPage(sanitizedFilter as QueryFilter<WebsiteToken>, {
        ...this._tenantOpts(tenantId),
        limit: options.limit || 100,
        offset: options.skip,
        sort: sort as any,
        total: "exact",
        skipMeta: true,
      });

      if (!pageRes.success) return pageRes as any;

      const scrubbedData = pageRes.data.items.map((t) => {
        const { token: _, ...rest } = t;
        return rest as WebsiteToken;
      });

      return {
        success: true,
        data: { data: scrubbedData, total: pageRes.data.total ?? scrubbedData.length },
      };
    } catch (error: any) {
      return {
        success: false,
        message: "Failed to list website tokens",
        error: createDatabaseError(error, "TOKEN_LIST_FAILED", error.message),
      };
    }
  }

  async delete(tokenId: DatabaseId, tenantId?: string): Promise<DatabaseResult<void>> {
    const result = await this.crud.delete(
      tokenId,
      tenantId ? { tenantId: tenantId as DatabaseId, permanent: true } : { permanent: true },
    );
    if (!result.success) return result as DatabaseResult<void>;
    return { success: true, data: undefined };
  }

  async getByName(name: string, tenantId?: string): Promise<DatabaseResult<WebsiteToken | null>> {
    return this.crud.findOne({ name } as QueryFilter<WebsiteToken>, this._tenantOpts(tenantId));
  }

  async verifyToken(
    plaintextToken: string,
    tenantId: string,
  ): Promise<DatabaseResult<WebsiteToken | null>> {
    try {
      const hashed = await hashCredentialSha256Hex(plaintextToken);
      return this.crud.findOne({ token: hashed, tenantId } as QueryFilter<WebsiteToken>, {
        tenantId: tenantId as DatabaseId,
      });
    } catch (error: any) {
      return {
        success: false,
        message: "Token verification failed",
        error: createDatabaseError(error, "TOKEN_VERIFY_FAILED", error.message),
      };
    }
  }

  async getByToken(
    plaintextToken: string,
    tenantId?: string,
  ): Promise<DatabaseResult<WebsiteToken | null>> {
    try {
      const hashed = await hashCredentialSha256Hex(plaintextToken);
      return this.getByTokenHash(hashed, tenantId);
    } catch (error: any) {
      return {
        success: false,
        message: "Failed to get token by value",
        error: createDatabaseError(error, "TOKEN_GET_FAILED", error.message),
      };
    }
  }

  async getByTokenHash(
    tokenHash: string,
    tenantId?: string,
  ): Promise<DatabaseResult<WebsiteToken | null>> {
    try {
      return this.crud.findOne(
        { token: tokenHash } as QueryFilter<WebsiteToken>,
        this._tenantOpts(tenantId, true),
      );
    } catch (error: any) {
      return {
        success: false,
        message: "Failed to get token by hash",
        error: createDatabaseError(error, "TOKEN_GET_FAILED", error.message),
      };
    }
  }

  async getById(
    tokenId: DatabaseId,
    tenantId?: string,
  ): Promise<DatabaseResult<WebsiteToken | null>> {
    return this.crud.findOne(
      { _id: tokenId } as QueryFilter<WebsiteToken>,
      this._tenantOpts(tenantId),
    );
  }
}

// ─── Themes ───────────────────────────────────────────────────────────────────
// System Logger

// Theme schema
const themeSchema = new Schema<Theme>(
  {
    _id: { type: String, required: true, default: () => generateId() }, // UUID
    name: { type: String, required: true },
    path: { type: String, required: true },
    isActive: { type: Boolean, default: false },
    isDefault: { type: Boolean, default: false },
    config: { type: Schema.Types.Mixed, default: {} },
    previewImage: String,
    customCss: { type: String },
    tenantId: { type: String, default: null, index: true },
    createdAt: { type: String, default: () => nowISODateString() },
    updatedAt: { type: String, default: () => nowISODateString() },
  },
  {
    timestamps: true,
    collection: "system_theme",
    strict: true,
  },
);

// Index
// Multi-tenant parity: uniqueness is scoped by (name, tenantId) — the SQL
// adapters declare `unique(name, tenantId)` (`themes_name_tenant_unique`). A
// bare unique `name` index would reject a second tenant's same-named theme.
themeSchema.index({ isActive: 1 });
themeSchema.index({ name: 1, tenantId: 1 }, { unique: true });

// Static methods
themeSchema.statics = {
  // Get active theme
  async getActiveTheme(): Promise<Theme | null> {
    try {
      const theme = await this.findOne({ isActive: true }).lean().exec();
      if (theme) {
        theme.createdAt = toISOString(theme.createdAt);
        theme.updatedAt = toISOString(theme.updatedAt);
      }
      return theme;
    } catch (error: any) {
      logger.error(`Error retrieving active theme: ${error.message}`);
      throw error;
    }
  },

  // Get theme by name
  async getThemeByName(name: string): Promise<Theme | null> {
    try {
      const theme = await this.findOne({ name }).lean().exec();
      if (theme) {
        theme.createdAt = toISOString(theme.createdAt);
        theme.updatedAt = toISOString(theme.updatedAt);
      }
      return theme;
    } catch (error: any) {
      logger.error(`Error retrieving theme by name: ${error.message}`);
      throw error;
    }
  },

  // Store themes (bulk upsert) - Optimized with bulkWrite for atomic operation
  async storeThemes(
    themes: Omit<Theme, "_id" | "createdAt" | "updatedAt">[],
    generateId: () => string,
  ): Promise<void> {
    if (themes.length === 0) {
      return;
    }

    try {
      // Build bulk operations: upsert each theme by name
      const operations = themes.map((themeData) => ({
        updateOne: {
          filter: { name: themeData.name },
          update: {
            $set: themeData,
            $setOnInsert: { _id: generateId() },
          },
          upsert: true,
        },
      }));

      // Execute all upserts in a single atomic database call
      // Performance: 10 themes = 1 DB call instead of 20 (10 findOne + 10 updateOne/create)
      const result = await this.bulkWrite(operations as mongoose.AnyBulkWriteOperation<Theme>[], {
        ordered: false,
      });

      logger.info(
        `Stored ${themes.length} themes via bulk operation ` +
          `(${result.upsertedCount} inserted, ${result.modifiedCount} updated)`,
      );
    } catch (error: any) {
      logger.error(`Error storing themes: ${error.message}`);
      throw error;
    }
  },

  // Get all themes
  async getAllThemes(): Promise<Theme[]> {
    try {
      const themes = await this.find().lean().exec();
      return themes.map((theme: Theme) => {
        theme.createdAt = toISOString(theme.createdAt);
        theme.updatedAt = toISOString(theme.updatedAt);
        return theme;
      });
    } catch (error: any) {
      logger.error(`Error retrieving all themes: ${error.message}`);
      throw error;
    }
  },
};

// Register the Theme model
if (!mongoose.models?.Theme) {
  mongoose.model<Theme>("Theme", themeSchema);
}

// --- Merged schema from deleted theme.ts ---

// --- Merged from theme.ts (model + statics) into methods for file reduction pilot ---

/**
 * @file src/databases/mongodb/methods/theme-methods.ts
 * @description Theme management for the MongoDB adapter.
 * This class uses Dependency Injection for the Mongoose model to ensure testability.
 */

// Define the model type for dependency injection, making the class testable.
type ThemeModelType = Model<Theme>;

export class MongoThemeMethods {
  private readonly themeModel: ThemeModelType;

  /**
   * Constructs the MongoThemeMethods instance.
   * @param {ThemeModelType} themeModel - The Mongoose model for themes.
   */
  constructor(themeModel: ThemeModelType) {
    this.themeModel = themeModel;
    logger.trace("MongoThemeMethods initialized.");
  }

  /**
   * Retrieves the currently active theme.
   * Cached with 300s TTL since active theme is accessed on every page load
   * @returns {Promise<DatabaseResult<Theme | null>>} The active theme object or null if none is active.
   */
  async getActive(options?: {
    tenantId?: string | null;
    systemScope?: SystemTenantScope;
  }): Promise<DatabaseResult<Theme | null>> {
    const effectiveTenantId =
      options?.tenantId === undefined ? null : (options.tenantId as string | null);
    const cacheKey = `theme:active:${effectiveTenantId === null ? "global" : effectiveTenantId}`;

    try {
      return await withCache(
        cacheKey,
        async () => {
          const theme = await this.themeModel
            .findOne({ isActive: true, tenantId: effectiveTenantId } as any)
            .lean()
            .exec();
          return { success: true, data: (theme as Theme) || null };
        },
        { category: CacheCategory.THEME, tenantId: effectiveTenantId },
      );
    } catch (error) {
      return {
        success: false,
        message: "Failed to get active theme",
        error: createDatabaseError(error, "THEME_FETCH_FAILED", "Failed to get active theme"),
      };
    }
  }

  /**
   * Retrieves the default theme (options-last; tenantId on options bag).
   */
  async getDefaultTheme(options?: {
    tenantId?: string | null;
    systemScope?: SystemTenantScope;
  }): Promise<DatabaseResult<Theme>> {
    // Fail-closed under MT: tenantId or withSystemScope(...) required (no auto-bypass)
    assertTenantContext(options as any, "system.themes.getDefaultTheme");

    const effectiveTenantId =
      options?.tenantId === undefined ? null : (options.tenantId as string | null);
    const cacheKey = `theme:default:${effectiveTenantId === null ? "global" : effectiveTenantId}`;

    return withCache(
      cacheKey,
      async () => {
        try {
          const theme = await this.themeModel
            .findOne({ isDefault: true, tenantId: effectiveTenantId } as any)
            .lean()
            .exec();
          if (!theme) {
            return {
              success: false,
              message: "Default theme not found",
              error: {
                code: "THEME_NOT_FOUND",
                message: "Default theme not found",
              },
            };
          }
          return { success: true, data: theme as Theme };
        } catch (error) {
          return {
            success: false,
            message: "Failed to get default theme",
            error: createDatabaseError(error, "THEME_FETCH_FAILED", "Failed to get default theme"),
          };
        }
      },
      { category: CacheCategory.THEME, tenantId: effectiveTenantId },
    );
  }

  // Wrapper methods to match DatabaseResult interface requirement if needed by IDBAdapter
  async getActiveTheme(options?: {
    tenantId?: string | null;
    systemScope?: SystemTenantScope;
  }): Promise<DatabaseResult<Theme>> {
    const result = await this.getActive(options);
    if (!result.success || !result.data) {
      return {
        success: false,
        message: "Active theme not found",
        error: { code: "THEME_NOT_FOUND", message: "Active theme not found" },
      };
    }
    return { success: true, data: result.data };
  }

  /**
   * Retrieves all themes from the database, sorted by order.
   * Cached with 300s TTL since theme list is frequently accessed in admin UI
   * @returns {Promise<DatabaseResult<Theme[]>>} An array of theme objects.
   */
  async getAllThemes(options?: {
    tenantId?: string | null;
    systemScope?: SystemTenantScope;
  }): Promise<DatabaseResult<Theme[]>> {
    const effectiveTenantId =
      options?.tenantId === undefined ? null : (options.tenantId as string | null);
    const cacheKey = `theme:all:${effectiveTenantId === null ? "global" : effectiveTenantId}`;

    try {
      return await withCache(
        cacheKey,
        async () => {
          const themes = await this.themeModel
            .find({ tenantId: effectiveTenantId } as any)
            .sort({ order: 1 })
            .lean()
            .exec();
          return { success: true, data: themes as Theme[] };
        },
        { category: CacheCategory.THEME, tenantId: effectiveTenantId },
      );
    } catch (error) {
      return {
        success: false,
        message: "Failed to get all themes",
        error: createDatabaseError(error, "THEME_FETCH_ALL_FAILED", "Failed to get all themes"),
      };
    }
  }

  /**
   * Retrieves a specific theme by name.
   * @param {string} themeName - The name of the theme to retrieve.
   * @param {string} [tenantId] - Optional tenant ID.
   * @returns {Promise<DatabaseResult<Theme | null>>} The theme object or null if not found.
   */
  async getTheme(
    themeName: string,
    tenantId?: string | null,
  ): Promise<DatabaseResult<Theme | null>> {
    const effectiveTenantId = tenantId === undefined ? null : tenantId;
    const cacheKey = `theme:${themeName}:${effectiveTenantId === null ? "global" : effectiveTenantId}`;

    return withCache(
      cacheKey,
      async () => {
        try {
          const theme = await this.themeModel
            .findOne({ name: themeName, tenantId: effectiveTenantId } as any)
            .lean()
            .exec();
          return { success: true, data: (theme as Theme) || null };
        } catch (error) {
          return {
            success: false,
            message: `Failed to get theme ${themeName}`,
            error: createDatabaseError(error, "THEME_FETCH_FAILED", "Failed to fetch theme"),
          };
        }
      },
      { category: CacheCategory.THEME, tenantId: effectiveTenantId },
    );
  }

  /**
   * Stores multiple themes in the database.
   * @param {Theme[]} themes - The themes to store.
   */
  async storeThemes(themes: Theme[]): Promise<DatabaseResult<void>> {
    try {
      for (const theme of themes) {
        await this.installOrUpdate(theme);
      }
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: "Failed to store themes",
        error: createDatabaseError(error, "THEME_STORE_FAILED", "Failed to store themes"),
      };
    }
  }

  /**
   * Placeholder for setupThemeModels if needed.
   */
  async setupThemeModels(tenantId?: string | null): Promise<DatabaseResult<void>> {
    logger.trace(`setupThemeModels called (MongoDB) for tenant: ${tenantId || "global"}`);
    return { success: true, data: undefined };
  }

  /**
   * Sets a specific theme as the active one. This will deactivate any other active theme.
   * @param {DatabaseId} themeId The ID of the theme to activate.
   * @returns {Promise<DatabaseResult<Theme | null>>} The updated theme object or null if not found.
   */
  async setActive(
    themeId: DatabaseId,
    tenantId?: string | null,
  ): Promise<DatabaseResult<Theme | null>> {
    const effectiveTenantId = tenantId === undefined ? null : tenantId;
    const result = await this._setUniqueFlag(themeId, "isActive", effectiveTenantId);
    await invalidateCategoryCache(CacheCategory.THEME, effectiveTenantId);
    return result;
  }

  /**
   * Sets a specific theme as the default one. This will unset any other default theme.
   * @param {DatabaseId} themeId The ID of the theme to set as default.
   * @returns {Promise<DatabaseResult<Theme | null>>} The updated theme object or null if not found.
   */
  async setDefault(
    themeId: DatabaseId,
    tenantId?: string | null,
  ): Promise<DatabaseResult<Theme | null>> {
    const effectiveTenantId = tenantId === undefined ? null : tenantId;
    const result = await this._setUniqueFlag(themeId, "isDefault", effectiveTenantId);
    await invalidateCategoryCache(CacheCategory.THEME, effectiveTenantId);
    return result;
  }

  /**
   * Installs (creates) a new theme in the database.
   * @param {Omit<Theme, '_id' | 'createdAt' | 'updatedAt'>} themeData - The theme data to install.
   * @returns {Promise<DatabaseResult<Theme>>} The newly created theme object.
   */
  async install(
    themeData: Omit<Theme, "_id" | "createdAt" | "updatedAt">,
  ): Promise<DatabaseResult<Theme>> {
    try {
      const newTheme = new this.themeModel(themeData);
      const savedTheme = await newTheme.save();
      await invalidateCategoryCache(CacheCategory.THEME, (themeData as any).tenantId || null);
      return { success: true, data: savedTheme.toObject() };
    } catch (error) {
      return {
        success: false,
        message: "Failed to install theme",
        error: createDatabaseError(error, "THEME_INSTALL_FAILED", "Failed to install theme"),
      };
    }
  }

  /**
   * Ensures a theme exists in the database.
   * Atomic upsert: query by name, only insert if not exists.
   * @param {Omit<Theme, '_id' | 'createdAt' | 'updatedAt'>} themeData - The theme data.
   * @returns {Promise<DatabaseResult<Theme>>} The theme object.
   */
  async ensure(
    themeData: Omit<Theme, "_id" | "createdAt" | "updatedAt">,
  ): Promise<DatabaseResult<Theme>> {
    try {
      const {
        _id,
        createdAt: _,
        updatedAt: __,
        ...rest
      } = themeData as unknown as Record<string, unknown>;
      const result = await this.themeModel
        .findOneAndUpdate(
          {
            name: themeData.name,
            tenantId: (themeData as any).tenantId || null,
          } as any,
          { $setOnInsert: rest },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
        )
        .lean()
        .exec();

      await invalidateCategoryCache(CacheCategory.THEME, (themeData as any).tenantId || null);
      return { success: true, data: result as Theme };
    } catch (error) {
      return {
        success: false,
        message: "Failed to ensure theme",
        error: createDatabaseError(error, "THEME_ENSURE_FAILED", "Failed to ensure theme"),
      };
    }
  }

  /**
   * Installs or updates a theme using atomic upsert operation.
   * @param {Theme} themeData - The complete theme data including _id.
   * @returns {Promise<DatabaseResult<Theme>>} The created or updated theme object.
   */
  async installOrUpdate(themeData: Theme): Promise<DatabaseResult<Theme>> {
    try {
      const result = await this.themeModel
        .findOneAndUpdate({ _id: themeData._id } as any, themeData, {
          upsert: true,
          returnDocument: "after",
          setDefaultsOnInsert: true,
        })
        .lean()
        .exec();

      await invalidateCategoryCache(CacheCategory.THEME, themeData.tenantId || null);
      return { success: true, data: result as Theme };
    } catch (error) {
      return {
        success: false,
        message: "Failed to install or update theme",
        error: createDatabaseError(
          error,
          "THEME_UPSERT_FAILED",
          "Failed to install or update theme",
        ),
      };
    }
  }

  /**
   * Uninstalls (deletes) a theme from the database.
   * @param {DatabaseId} themeId - The ID of the theme to uninstall.
   * @returns {Promise<DatabaseResult<boolean>>} True if a theme was deleted, false otherwise.
   */
  async uninstall(themeId: DatabaseId): Promise<DatabaseResult<boolean>> {
    try {
      const doc = await this.themeModel.findById(themeId).lean().exec();
      const result = await this.themeModel.findByIdAndDelete(themeId).exec();
      if (doc) {
        await invalidateCategoryCache(CacheCategory.THEME, doc.tenantId || null);
      }
      return { success: true, data: !!result };
    } catch (error) {
      return {
        success: false,
        message: "Failed to uninstall theme",
        error: createDatabaseError(error, "THEME_UNINSTALL_FAILED", "Failed to uninstall theme"),
      };
    }
  }

  /**
   * Updates an existing theme's data.
   * @param {DatabaseId} themeId - The ID of the theme to update.
   * @param {Partial<Omit<Theme, '_id' | 'createdAt' | 'updatedAt'>>} themeData - The fields to update.
   * @returns {Promise<DatabaseResult<Theme | null>>} The updated theme object, or null if not found.
   */
  async update(
    themeId: DatabaseId,
    themeData: Partial<Omit<Theme, "_id" | "createdAt" | "updatedAt">>,
    tenantId?: string | null,
  ): Promise<DatabaseResult<Theme | null>> {
    try {
      const effectiveTenantId = tenantId === undefined ? null : tenantId;
      const result = await this.themeModel
        .findOneAndUpdate(
          { _id: themeId, tenantId: effectiveTenantId } as any,
          { $set: { ...themeData, updatedAt: nowISODateString() } },
          { returnDocument: "after" },
        )
        .lean()
        .exec();

      await invalidateCategoryCache(CacheCategory.THEME, effectiveTenantId);
      return { success: true, data: (result as Theme) || null };
    } catch (error) {
      return {
        success: false,
        message: "Failed to update theme",
        error: createDatabaseError(error, "THEME_UPDATE_FAILED", "Failed to update theme"),
      };
    }
  }

  /**
   * A private helper to atomically set a unique boolean flag on a document.
   */
  private async _setUniqueFlag(
    themeId: DatabaseId,
    flag: "isActive" | "isDefault",
    tenantId?: string | null,
  ): Promise<DatabaseResult<Theme | null>> {
    const effectiveTenantId = tenantId === undefined ? null : tenantId;
    try {
      await this.themeModel.bulkWrite([
        {
          updateMany: {
            filter: {
              _id: { $ne: themeId },
              tenantId: effectiveTenantId,
            } as any,
            update: { $set: { [flag]: false } },
          },
        },
        {
          updateOne: {
            filter: { _id: themeId, tenantId: effectiveTenantId } as any,
            update: { $set: { [flag]: true } },
          },
        },
      ]);

      const updatedTheme = await this.themeModel
        .findOne({ _id: themeId, tenantId: effectiveTenantId } as any)
        .lean()
        .exec();
      return { success: true, data: (updatedTheme as Theme) || null };
    } catch (error) {
      return {
        success: false,
        message: `Failed to set the '${flag}' flag`,
        error: createDatabaseError(
          error,
          "THEME_FLAG_UPDATE_FAILED",
          `Failed to set the '${flag}' flag for theme ${themeId} in tenant ${effectiveTenantId || "global"}`,
        ),
      };
    }
  }
}
