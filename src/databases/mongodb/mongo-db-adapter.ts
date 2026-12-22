/**
 * @file src/databases/mongodb/mongo-db-adapter.ts
 * @description MongoDB adapter for SveltyCMS - Modularized version.
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

import { MongoAdapterCore } from "./adapter-core";
import { logger } from "@utils/logger";
import type {
  IDBAdapter,
  DatabaseResult,
  ICrudAdapter,
  IAuthAdapter,
  IContentAdapter,
  IMediaAdapter,
  ISystemAdapter,
  IMonitoringAdapter,
  ICollectionAdapter,
  IFtsAdapter,
  BaseEntity,
  QueryBuilder,
} from "../db-interface";

import { MongoCrudModule } from "./crud-module";
import { MongoAuthModule } from "./auth-module";
import { MongoContentModule } from "./content-module";
import { MongoMediaModule } from "./media-module";
import { MongoSystemModule } from "./system-module";
import { MongoMonitoringModule } from "./monitoring-module";
import { MongoCollectionModule } from "./collection-module";
import { normalizeCollectionName } from "./mongodb-utils";
import { MongoBatchModule } from "./batch-module";
import { MongoTransactionModule } from "./transaction-module";
import { MongoQueryBuilder } from "./mongo-query-builder";
import { MongoFtsAdapter } from "./fts-adapter";
import { getDefaultRoles } from "../auth/default-roles";
import { generateId, normalizePath, validateId, createPagination } from "./mongodb-utils";

export class MongoDBAdapter extends MongoAdapterCore implements IDBAdapter {
  public readonly type = "mongodb";

  // Public interface modules (Lazy-loaded via Getters)
  public get crud(): ICrudAdapter {
    return (this._crud ??= new MongoCrudModule(this));
  }

  public set crud(wrapper: ICrudAdapter) {
    this._crud = wrapper;
  }

  public get auth(): IAuthAdapter {
    return (this._auth ??= new MongoAuthModule(this));
  }

  public get content(): IContentAdapter {
    return (this._content ??= new MongoContentModule(this));
  }

  public get media(): IMediaAdapter {
    return (this._media ??= new MongoMediaModule(this));
  }

  public get system(): ISystemAdapter {
    return (this._system ??= new MongoSystemModule(this));
  }

  public get monitoring(): IMonitoringAdapter {
    return (this._monitoring ??= new MongoMonitoringModule(this));
  }

  public get collection(): ICollectionAdapter {
    return (this._collection ??= new MongoCollectionModule(this));
  }

  private _fts?: IFtsAdapter;

  public get fts(): IFtsAdapter {
    return (this._fts ??= new MongoFtsAdapter(this as unknown as IDBAdapter));
  }

  public get batch(): IDBAdapter["batch"] {
    return (this._batch ??= new MongoBatchModule(this) as any);
  }

  // Internal lazy modules
  private _crud?: ICrudAdapter;
  private _auth?: IAuthAdapter;
  private _content?: IContentAdapter;
  private _media?: IMediaAdapter;
  private _system?: ISystemAdapter;
  private _monitoring?: IMonitoringAdapter;
  private _collection?: ICollectionAdapter;
  private _batch?: IDBAdapter["batch"];
  private _transactionModule?: MongoTransactionModule;

  public get transactionModule(): MongoTransactionModule {
    return (this._transactionModule ??= new MongoTransactionModule(this));
  }

  constructor(_config: any = {}) {
    super();
  }

  private _versionCache: string | null = null;

  async getVersion(): Promise<DatabaseResult<string>> {
    if (this._versionCache) {
      return { success: true, data: this._versionCache };
    }
    if (!this.isConnected()) return this.notConnectedError();
    try {
      const admin = this.connection!.db!.admin();
      const serverStatus = await admin.serverStatus();
      const ver = serverStatus.version as string;
      this._versionCache = ver;
      return { success: true, data: ver };
    } catch (err: any) {
      return this.handleError(err, "GET_VERSION_FAILED");
    }
  }

  override async disconnect(): Promise<DatabaseResult<void>> {
    this._versionCache = null;
    return super.disconnect();
  }

  async clearDatabase(): Promise<DatabaseResult<void>> {
    if (!this.isConnected()) return this.notConnectedError();
    if (this.connection!.db) {
      const db = this.connection!.db;
      // Soft-delete documents in parallel with deleteMany({}) instead of dropCollection().
      // Preserves pre-built indexes across test resets to prevent high re-indexing overhead.
      const cols = await db.listCollections().toArray();
      await Promise.all(
        cols.map(async (c) => {
          if (!c.name.startsWith("system.")) {
            await db
              .collection(c.name)
              .deleteMany({})
              .catch(() => {
                logger.debug(`Failed to clear MongoDB collection ${c.name} during clearDatabase`);
              });
          }
        }),
      );
    }
    return { success: true, data: undefined };
  }

  async getConnectionHealth(): Promise<
    DatabaseResult<{
      healthy: boolean;
      latency: number;
      activeConnections: number;
    }>
  > {
    if (!this.isConnected()) {
      // Keep the existing disconnected shape (success envelope, healthy: false).
      return {
        success: true,
        data: {
          healthy: false,
          latency: 0,
          activeConnections: 0,
        },
      };
    }
    // Real ping with latency measurement (parity with the SQL adapters).
    const start = performance.now();
    try {
      const admin = this.connection!.db!.admin();
      await admin.ping();
      const latency = Math.round(performance.now() - start);
      return {
        success: true,
        data: {
          healthy: true,
          latency,
          activeConnections: 1,
        },
      };
    } catch (error) {
      // Ping failed — return the same failure shape used when disconnected.
      logger.debug("[MongoDB] Health ping failed:", error);
      return {
        success: true,
        data: {
          healthy: false,
          latency: 0,
          activeConnections: 0,
        },
      };
    }
  }

  async isEmpty(): Promise<DatabaseResult<boolean>> {
    if (!this.isConnected())
      return {
        success: false,
        message: "Not connected",
        error: { code: "NOT_CONNECTED", message: "Not connected" },
      };
    try {
      const collections = await this.connection!.db!.listCollections().toArray();
      return { success: true, data: collections.length === 0 };
    } catch (err: any) {
      return this.handleError(err, "CHECK_EMPTY_FAILED");
    }
  }

  queryBuilder<T extends BaseEntity>(collection: string): QueryBuilder<T> {
    // 🐛 RESOLUTION-PARITY FIX: content collections register their Mongoose model
    // under the NORMALIZED name (see MongoCollectionMethods.createModel), but this
    // used the raw name. The lookup missed, `_getOrCreateModel` then built a generic
    // model bound to a DIFFERENTLY named MongoDB collection — so every builder
    // operation (find/count/updateMany/deleteMany) silently ran against an empty
    // collection while `crud.*` worked. Resolve exactly like MongoCrudModule._getRepo.
    const model = this._getOrCreateModel(normalizeCollectionName(collection));
    return new MongoQueryBuilder<T>(model as any, (query) => this.mapQuery(query));
  }

  async transaction<T>(
    fn: (transaction: any) => Promise<DatabaseResult<T>>,
  ): Promise<DatabaseResult<T>> {
    if (!this.capabilities.supportsTransactions) {
      return {
        success: false,
        message: "Transactions disabled — MongoDB requires a replica set or sharded cluster",
        error: {
          code: "TRANSACTIONS_DISABLED",
          message: "MongoDB standalone does not support transactions",
        },
      };
    }
    return this.transactionModule.execute(fn);
  }

  /**
   * Placeholder for cleanup maintenance.
   * MongoDB handles this automatically via the TTL indexes provisioned at connect
   * (`auth_tokens.expires`, `auth_sessions.expires`).
   */
  public async cleanupExpiredData(): Promise<DatabaseResult<{ sessions: number; tokens: number }>> {
    return { success: true, data: { sessions: 0, tokens: 0 } };
  }

  // Lifecycle methods to ensure specific domains are initialized
  async ensureSystem(): Promise<void> {
    // Logic moved to SystemModule, but we can call it if needed
  }

  async ensureAuth(): Promise<void> {
    if (this.auth && typeof (this.auth as any).setupAuthModels === "function") {
      await (this.auth as any).setupAuthModels();
    }

    // Seed roles if missing
    const rolesRes = await this.auth.getAllRoles(withSystemScope("bootstrap"));
    if (rolesRes.length === 0) {
      const roles = getDefaultRoles();
      for (const role of roles) {
        const result = await this.auth.createRole({
          ...role,
          tenantId: "global", // Default tenant for system roles
        } as any);

        if (!result.success) {
          throw new Error(
            `Failed to seed role "${role.name}": ${result.error?.message || result.message}`,
          );
        }
      }
    }
  }

  async ensureCollections(): Promise<void> {
    // Logic handled in CollectionModule
  }

  async ensureMedia(): Promise<void> {
    // Logic handled in MediaModule
  }

  async ensureContent(): Promise<void> {
    // Logic handled in ContentModule
  }

  async ensureMonitoring(): Promise<void> {
    // Logic handled in MonitoringModule
  }

  public utils = {
    generateId: () => generateId(),
    normalizePath: (path: string) => normalizePath(path),
    validateId: (id: string) => validateId(id),
    createPagination: <T>(items: T[], options: any) => createPagination(items, options),
  };
}
