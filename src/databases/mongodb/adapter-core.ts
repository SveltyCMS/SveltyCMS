/**
 * @file src/databases/mongodb/adapter/adapter-core.ts
 * @description Core functionality shared across MongoDB adapter modules.
 *
 * @env MONGODB_IDLE_TIMEOUT_MS   Maximum idle time for pooled connections in **ms** (validated non-negative integer).
 *                                Default `0` (driver-managed: no forced idle disconnect).
 *                                Set to a positive value (e.g. `300000` = 5 min) when
 *                                behind a load balancer that silently closes idle sockets.
 * @env MONGODB_HEARTBEAT_MS      Frequency of server heartbeat pings in ms (validated integer >= 500). Default `10000`.
 * @env MONGO_COMPRESSORS         Wire compression allowlist: `auto`, `none`, `zstd`, `snappy`, `zstd,snappy`. Default: `auto`.
 * @env MONGODB_FAMILY            Optional IP family `4` or `6` (unset: driver default).
 * @env MONGODB_READ_CONCERN      Optional connection-level read concern.
 * @env MONGODB_WRITE_CONCERN     Optional connection-level write concern (normalized to `{ w, j, wtimeout }`).
 * @env MONGODB_RETRY_WRITES      Optional boolean retry-writes toggle.
 * @env MONGODB_RETRY_READS       Optional boolean retry-reads toggle.
 * @env MONGODB_ALLOW_DISK_USE    Aggregation/stream spill toggle (default `true`).
 */

// 🟢 Bun/Node compatibility: Shim `node:v8` for the `bson` package
import "@utils/v8-shim";

import { createRequire } from "node:module";
if (import.meta.env?.SSR && typeof (globalThis as any).require === "undefined") {
  (globalThis as any).require = createRequire(import.meta.url);
}

import mongoose from "mongoose";
import { sanitizeMongoQuery } from "@src/utils/security/mongo-sanitize";
import { logger } from "@utils/logger";
import { getHardwareProfile } from "@utils/hardware-profile";
import { BaseAdapter } from "../core/base-adapter";
import type { DatabaseCapabilities, DatabaseResult, ConnectionPoolOptions } from "../db-interface";
import { getDatabaseConnectionString } from "../config-state";
import { isLoopbackHost } from "../db-local-socket";
import type { Connection, Schema as MongooseSchema } from "mongoose";
import {
  contentStructureSchema,
  registerContentStructureDiscriminators,
  draftSchema,
  revisionSchema,
  themeSchema,
  systemSettingSchema,
  systemPreferencesSchema,
  outboxSchema,
  pluginStorageSchema,
  websiteTokenSchema,
  systemVirtualFolderSchema,
  mediaSchema,
  mediaFolderSchema,
  tenantSchema,
  jobSchema,
  roleSchema,
} from "./schema";
// widgetSchema loaded lazily inside registerSystemModels to avoid adapter-core ↔ system-entities ↔ crud-module cycle
import { UserSchema, SessionSchema, TokenSchema, ApiKeySchema } from "./auth-module";
import { normalizeCollectionName } from "./mongodb-utils";

/** Probes an optional wire-compression peer without failing the connection. */
async function probeCompressor(name: MongoCompressor): Promise<boolean> {
  try {
    if (name === "zstd") {
      // @ts-expect-error - optional peer for zstd wire compression
      await import("@mongodb-js/zstd");
    } else {
      // @ts-expect-error - optional peer for snappy wire compression
      await import("snappy");
    }
    return true;
  } catch (error) {
    logger.debug(`[adapter-core] Optional MongoDB compressor "${name}" unavailable`, error);
    return false;
  }
}

/** Escapes special regex characters so user input can't inject patterns or ReDoS. */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Operator translation table — module-scoped so the hot query-mapping walk
 * never allocates it per condition (`addMongoCondition` runs per filter key).
 */
const MONGO_OP_MAP: Record<string, string> = {
  $eq: "$eq",
  $ne: "$ne",
  $gt: "$gt",
  $gte: "$gte",
  $lt: "$lt",
  $lte: "$lte",
  $in: "$in",
  $nin: "$nin",
  $exists: "$exists",
  $contains: "$regex",
  // Case-insensitive operators mirror the SQL builder and the in-memory path:
  // anchored regex for ieq/nieq, substring regex for contains/nicontains.
  $ieq: "$regex",
  $nieq: "$not",
  $nicontains: "$not",
  $like: "$regex",
};

/**
 * Portable filter keys emitted by `compileBooleanFilterGroup` (`boolean-filter`)
 * versus their Mongo `$` spelling. The REST / bracket pipeline rewrites these
 * upstream, but the `filterLogic` advanced-filter path can hand the bare keys
 * straight through — so translate them here. Anything else remains the existing
 * whole-value `$eq` (rejected by the filterable-fields guard before it can match
 * nothing).
 */
const PORTABLE_OPERATOR_TO_MONGO: Readonly<Record<string, string>> = Object.freeze({
  ne: "$ne",
  gt: "$gt",
  gte: "$gte",
  lt: "$lt",
  lte: "$lte",
});

/**
 * Mongoose global toObject/toJSON options mutate SHARED global state — apply
 * them once per process instead of on every connect() (multiple connections or
 * concurrent test harnesses would otherwise clobber each other's settings).
 */
let mongooseGlobalsConfigured = false;
function configureMongooseGlobals(options: Record<string, unknown>): void {
  if (mongooseGlobalsConfigured) return;
  mongooseGlobalsConfigured = true;
  mongoose.set("toObject", options);
  mongoose.set("toJSON", options);
  mongoose.set("bufferCommands", false);
  mongoose.set("autoCreate", false);
}

export abstract class MongoAdapterCore extends BaseAdapter {
  protected _connection: mongoose.Connection | null = null;
  protected _models: Map<string, mongoose.Model<any>> = new Map();

  public capabilities: DatabaseCapabilities = {
    maxBatchSize: 1000,
    supportsTransactions: false,
    supportsAggregation: true,
    maxQueryComplexity: 100,
    supportsFullTextSearch: true,
    supportsIndexing: true,
    supportsPartitioning: false,
    supportsStreaming: true,
    supportsNativeJson: true,
    supportsReturning: true,
    supportsWriteCoalescing: true,
    supportsPreparedStatementWarmup: false,
    supportsWireStreaming: false,
    supportsVectorSearch: false,
  };

  public get connection(): mongoose.Connection | null {
    return this._connection;
  }

  public isConnected(): boolean {
    return !!this._connection && this._connection.readyState === 1;
  }

  async connect(
    connectionStringOrOptions: string | ConnectionPoolOptions,
    options?: mongoose.ConnectOptions,
  ): Promise<DatabaseResult<void>> {
    try {
      let connectionString =
        typeof connectionStringOrOptions === "string"
          ? connectionStringOrOptions
          : (connectionStringOrOptions as any)?.connectionString || "";

      if (!connectionString) {
        connectionString = getDatabaseConnectionString();
      }

      if (!connectionString) {
        throw new Error("Missing MongoDB connection string.");
      }

      if (this.isConnected()) {
        return { success: true, data: undefined };
      }

      const poolOptions =
        typeof connectionStringOrOptions === "object" && connectionStringOrOptions !== null
          ? connectionStringOrOptions
          : {};

      let mongoHost = "";
      try {
        mongoHost = new URL(connectionString.replace(/^mongodb(\+srv)?:/, "http:")).hostname;
      } catch {
        mongoHost = "";
      }
      const loopback = isLoopbackHost(mongoHost);
      const isSrv = /^mongodb\+srv:/i.test(connectionString);

      const envConfig = parseMongoConnectionEnv(process.env, (message) => logger.warn(message));

      // Compressors: explicit selection is honored on every host; `auto` disables on
      // loopback because compression costs CPU on small payloads (REST point reads).
      const compressors: string[] = [];
      const probeCompression =
        envConfig.compressors.mode === "explicit" ||
        (envConfig.compressors.mode === "auto" && !loopback);
      if (probeCompression) {
        const requested: MongoCompressor[] =
          envConfig.compressors.mode === "explicit"
            ? envConfig.compressors.requested
            : ["zstd", "snappy"];
        for (const compressor of requested) {
          if (await probeCompressor(compressor)) compressors.push(compressor);
        }
      }

      const isTestMode =
        (globalThis as any).process?.env?.TEST_MODE === "true" ||
        (globalThis as any).process?.env?.VITE_TEST_MODE === "true" ||
        (globalThis as any).process?.env?.NODE_ENV === "test" ||
        !!(globalThis as any).process?.env?.VITEST ||
        !!(globalThis as any).process?.env?.BUN_TEST;

      const connectOptions: mongoose.ConnectOptions = {
        ...options,
        autoIndex: false,
        autoCreate: false,
        bufferCommands: false,
        // 🧠 HARDWARE-ADAPTIVE: pool scales with the detected machine (weak VPS →
        // few connections, big box → the historical 100-ceiling). minPoolSize
        // pre-spawns sockets, so it stays modest on small hosts.
        maxPoolSize: poolOptions.maxConnections || getHardwareProfile().dbPoolSize,
        minPoolSize: poolOptions.minConnections || getHardwareProfile().mongoMinPool,
        serverSelectionTimeoutMS: poolOptions.connectionTimeout || 30000,
        socketTimeoutMS: 45000,
        // maxIdleTimeMS: 0 = driver-managed (no forced idle disconnect).
        // Set MONGODB_IDLE_TIMEOUT_MS to a positive value when behind a load balancer
        // that silently closes idle sockets (avoids broken-pipe errors on next use).
        maxIdleTimeMS: envConfig.idleTimeoutMs,
        // heartbeatFrequencyMS: how often the driver pings the server to detect topology
        // changes. Default 10s is suitable for most deployments.
        heartbeatFrequencyMS: envConfig.heartbeatMs,
        ...(envConfig.family ? { family: envConfig.family } : {}),
        // directConnection is only valid for a single-host, non-SRV URI.
        ...(loopback && !isSrv ? { directConnection: true } : {}),
        connectTimeoutMS: 10000,
        waitQueueTimeoutMS: 10000,
        ...(envConfig.readConcern ? { readConcern: { level: envConfig.readConcern } } : {}),
        ...(envConfig.writeConcern ? { writeConcern: envConfig.writeConcern } : {}),
        ...(envConfig.retryWrites !== undefined ? { retryWrites: envConfig.retryWrites } : {}),
        ...(envConfig.retryReads !== undefined ? { retryReads: envConfig.retryReads } : {}),
        // Prefer `journal` over deprecated `j` (driver warns / may reject in newer majors)
        ...(isTestMode ? ({ w: 1, journal: false } as any) : {}),
        ...(compressors.length > 0 ? { compressors: compressors as any } : {}),
      };

      const globalOptions = {
        flattenUUIDs: true,
        flattenObjectIds: true,
        flattenMaps: true,
        getters: true,
        virtuals: true,
      };

      configureMongooseGlobals(globalOptions);

      this._connection = await mongoose
        .createConnection(connectionString, connectOptions)
        .asPromise()
        .catch(async (err: unknown) => {
          const connectErr = err as { name?: string; message?: string } | null;
          if (
            connectErr?.name === "MongoMissingDependencyError" ||
            (connectErr?.message || "").includes("snappy") ||
            (connectErr?.message || "").includes("zstd")
          ) {
            logger.warn(
              "Optional MongoDB wire-compressor module(s) not installed (or probe missed it) — retrying connection with no compression",
            );
            const fallbackOpts = { ...connectOptions };
            delete (fallbackOpts as { compressors?: unknown }).compressors;
            return mongoose.createConnection(connectionString, fallbackOpts).asPromise();
          }
          throw err;
        });

      this.connected = true;
      this.capabilities.supportsTransactions = false;

      // FAIL-CLOSED server-version gate (8.0–9.0 window). Closes the connection and throws
      // when buildInfo failures or an unparseable version would otherwise skip the check.
      await this.assertSupportedServerVersion();
      await this.detectTransactionSupport();

      await registerSystemModels(this._connection);
      await this.ensureModelIndexes();

      logger.info("Connected to MongoDB");
      return { success: true, data: undefined };
    } catch (err) {
      if (this._connection) {
        await this._connection.close().catch((closeErr) => {
          logger.debug("[MongoDB] Failed to close connection after startup failure", closeErr);
        });
        this._connection = null;
      }
      this.connected = false;
      return this.handleError(err, "DB_CONNECTION_FAILED");
    }
  }

  async disconnect(): Promise<DatabaseResult<void>> {
    try {
      if (this._connection) {
        (this as any).__intentionalDisconnect__ = true;
        await this._connection.close();
        this._connection = null;
      }
      this.connected = false;
      this.capabilities.supportsTransactions = false;
      logger.info("Disconnected from MongoDB");
      return { success: true, data: undefined };
    } catch (err: any) {
      return this.handleError(err, "DB_DISCONNECT_FAILED");
    }
  }

  /** Closes and clears the connection, then throws a startup-validation failure. */
  private async rejectConnection(message: string): Promise<never> {
    try {
      await this._connection?.close();
    } catch (error) {
      logger.debug("[MongoDB] Failed to close connection after startup validation failure", error);
    }
    this._connection = null;
    this.connected = false;
    this.capabilities.supportsTransactions = false;
    throw new Error(message);
  }

  /**
   * FAIL-CLOSED MongoDB server-version gate: accepts the documented 8.0–9.0 window
   * and refuses the connection when `buildInfo` fails, yields no parseable version,
   * or reports a major outside 8–9.
   */
  private async assertSupportedServerVersion(): Promise<void> {
    const connection = this._connection;
    const db = connection?.db;
    if (!connection || !db) {
      return this.rejectConnection(
        "Unable to verify MongoDB server version: connection has no database handle. SveltyCMS requires MongoDB 8.0+ (8.0–9.0).",
      );
    }

    let buildInfo: { version?: unknown; versionArray?: unknown } | null = null;
    try {
      buildInfo = (await db.admin().command({ buildInfo: 1 })) as {
        version?: unknown;
        versionArray?: unknown;
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.rejectConnection(
        `Unable to verify MongoDB server version (${reason}): SveltyCMS requires MongoDB 8.0+ (8.0–9.0).`,
      );
    }

    const versionArray = Array.isArray(buildInfo?.versionArray) ? buildInfo.versionArray : null;
    const major = versionArray ? Number(versionArray[0]) : 0;
    if (!Number.isFinite(major) || major < 8 || major > 9) {
      const reported = buildInfo?.version ?? (major > 0 ? `${major}.x` : "unknown");
      return this.rejectConnection(
        `Unsupported MongoDB server version (${String(reported)}): SveltyCMS requires MongoDB 8.0+ (8.0–9.0).`,
      );
    }
  }

  /**
   * Detects replica-set / sharded-cluster topology via `hello` and enables the
   * transaction capability when the server actually supports multi-document
   * transactions. Standalone servers keep transactions disabled.
   */
  private async detectTransactionSupport(): Promise<void> {
    const db = this._connection?.db;
    if (!db) {
      this.capabilities.supportsTransactions = false;
      return;
    }
    try {
      const hello = (await db.admin().command({ hello: 1 })) as {
        setName?: unknown;
        msg?: unknown;
      };
      const isReplicaSet = typeof hello?.setName === "string" && hello.setName.length > 0;
      const isSharded = hello?.msg === "isdbgrid";
      this.capabilities.supportsTransactions = isReplicaSet || isSharded;
      if (this.capabilities.supportsTransactions) {
        logger.debug(
          `[MongoDB] Transactions enabled (${isSharded ? "sharded cluster" : `replica set ${String(hello.setName)}`})`,
        );
      }
    } catch (error) {
      this.capabilities.supportsTransactions = false;
      logger.warn(
        "[MongoDB] Topology detection via hello failed — transactions remain disabled",
        error,
      );
    }
  }

  /**
   * Provisions every schema-declared index on the connection's registered models.
   * With `autoIndex: false` / `autoCreate: false` this is the only place TTL,
   * unique, compound and text indexes are created. Failures are logged per target
   * and abort the connection with a clear summary instead of being ignored.
   */
  protected async ensureModelIndexes(): Promise<void> {
    const connection = this._connection;
    if (!connection) {
      throw new Error("Cannot provision MongoDB indexes: no connection");
    }

    const failures: Array<{ target: string; error: unknown }> = [];
    const registeredModels = Object.values(connection.models ?? {});

    for (const model of registeredModels) {
      const schemaIndexes =
        typeof model.schema?.indexes === "function" ? model.schema.indexes() : [];
      if (!Array.isArray(schemaIndexes) || schemaIndexes.length === 0) continue;
      const target = model.modelName || model.collection?.name || "unknown";
      try {
        if (typeof model.createIndexes === "function") {
          await model.createIndexes();
        } else if (typeof model.collection?.createIndexes === "function") {
          await model.collection.createIndexes(
            schemaIndexes.map(([key, indexOptions]) => ({
              key,
              ...indexOptions,
            })) as never,
          );
        } else {
          throw new Error("model exposes neither createIndexes nor collection.createIndexes");
        }
      } catch (error) {
        failures.push({ target, error });
      }
    }

    const systemGuards: Array<[string, () => Promise<void>]> = [
      ["audit_logs_chain_unique", () => this.ensureAuditChainForkGuard()],
      ["content_relations_indexes", () => this.ensureContentRelationIndexes()],
      ["system_preferences_indexes", () => this.ensureSystemPreferenceIndexGuard()],
    ];
    for (const [target, run] of systemGuards) {
      try {
        await run();
      } catch (error) {
        failures.push({ target, error });
      }
    }

    if (failures.length > 0) {
      const summary = failures.map(({ target, error }) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`[MongoDB] Index provisioning failed for ${target}: ${message}`, error);
        return `${target} (${message})`;
      });
      throw new Error(`MongoDB index provisioning failed: ${summary.join("; ")}`);
    }
  }

  /**
   * 🔒 Fork guard for the audit hash chain.
   *
   * Two writers that read the same chain head must not both be able to insert a child of
   * it. PostgreSQL, MariaDB and SQLite get this from the `SYSTEM_SCHEMA` unique index on
   * `(chainScope, previousHash)`; MongoDB has no spec-driven index path for schemaless
   * system collections, so it is created here on connect.
   *
   * `partialFilterExpression` is required, not cosmetic: a unique compound index treats a
   * missing field as NULL, so every row written before `chainScope` existed would collide
   * with the others and the index would never build.
   *
   * Idempotent (same key + options = no-op). Failures propagate to `ensureModelIndexes`
   * which logs the target and aborts the connection with a clear error.
   */
  private async ensureAuditChainForkGuard(): Promise<void> {
    // Must use the SAME name resolution the CRUD path uses (`normalizeCollectionName`),
    // otherwise the index lands on a differently named collection that never receives
    // a row and the guard silently does nothing.
    const model = this._getOrCreateModel(normalizeCollectionName("auditLogs"));
    await model.collection.createIndex(
      { chainScope: 1, previousHash: 1 },
      {
        unique: true,
        name: "audit_logs_chain_unique",
        partialFilterExpression: { chainScope: { $exists: true } },
      },
    );
  }

  /**
   * Index guards for the `content_relations` junction table.
   *
   * PostgreSQL, MariaDB and SQLite get these from the `SYSTEM_SCHEMA` index specs;
   * MongoDB has no spec-driven index path for schemaless system collections, so it
   * is created here on connect. A unique compound index treats a missing field as
   * NULL, so a missing tenantId still collides with other missing tenantIds —
   * acceptable for the single-tenant case.
   *
   * Idempotent (same key + options = no-op). Failures propagate to `ensureModelIndexes`
   * which logs the target and aborts the connection with a clear error.
   */
  private async ensureContentRelationIndexes(): Promise<void> {
    // Must use the SAME name resolution the CRUD path uses (`normalizeCollectionName`),
    // otherwise the indexes land on a differently named collection that never receives
    // a row and the guards silently do nothing.
    const model = this._getOrCreateModel(normalizeCollectionName("contentRelations"));
    await model.collection.createIndex(
      { tenantId: 1, sourceCollection: 1, fieldName: 1, sourceId: 1, targetId: 1 },
      { name: "content_relations_unique", unique: true },
    );
    await model.collection.createIndex(
      { tenantId: 1, targetCollection: 1, targetId: 1 },
      { name: "content_relations_target_idx" },
    );
    await model.collection.createIndex(
      { tenantId: 1, sourceCollection: 1, sourceId: 1 },
      { name: "content_relations_source_idx" },
    );
  }

  /**
   * Upgrade guard for the `system_preferences` and `system_theme` collections.
   *
   * Older releases stored user dashboard layouts on `system_preferences` with a
   * unique `(userId, layoutId, scope)` index, and the theme schema carried a
   * global unique `name` index. Both were later replaced (key/value preferences
   * with partial `(key, tenantId)` / `(key, userId)` uniqueness; themes with
   * `(name, tenantId)`). `createIndexes()` only creates, never drops, so this
   * guard removes the legacy indexes that would otherwise keep the old
   * constraints alive — `key_1_tenantId_1` in particular collides with every
   * user-scope row's `tenantId: null`.
   *
   * Idempotent (missing indexes are skipped). Failures propagate to
   * `ensureModelIndexes`, which logs the target and aborts the connection.
   */
  private async ensureSystemPreferenceIndexGuard(): Promise<void> {
    const connection = this._connection;
    if (!connection) throw new Error("Database not connected");

    await this._dropLegacyIndexes(connection.models?.SystemPreferences, [
      "key_1_tenantId_1",
      "userId_1_layoutId_1_scope_1",
    ]);
    await this._dropLegacyIndexes(connection.models?.system_theme, ["name_1"]);
  }

  /**
   * Drops legacy indexes by name if they still exist on a model's collection.
   * Tolerates missing models/collections and mock collections without the
   * `indexes`/`dropIndex` methods so it stays a no-op in unit harnesses.
   */
  private async _dropLegacyIndexes(
    model: mongoose.Model<any> | undefined,
    legacyNames: string[],
  ): Promise<void> {
    const collection = model?.collection;
    if (!collection) return;
    if (typeof collection.indexes !== "function" || typeof collection.dropIndex !== "function") {
      return;
    }
    const existing = (await collection.indexes()) as Array<{ name?: string }>;
    const present = new Set(
      (existing ?? []).map((index) => index?.name).filter((name): name is string => !!name),
    );
    for (const name of legacyNames) {
      if (present.has(name)) {
        await collection.dropIndex(name);
        logger.info(`[MongoDB] Dropped legacy index '${name}' on '${model.modelName}'`);
      }
    }
  }

  public _getOrCreateModel(collection: string, schema?: mongoose.Schema): mongoose.Model<any> {
    if (!this._connection) {
      throw new Error("Database not connected");
    }
    if (this._connection.models[collection]) {
      return this._connection.models[collection];
    }
    if (schema) {
      return this._connection.model(collection, schema) as unknown as mongoose.Model<any>;
    }
    const genericSchema = new mongoose.Schema(
      { _id: { type: String, required: true } },
      {
        strict: false,
        timestamps: true,
        versionKey: false,
        id: false,
        suppressReservedKeysWarning: true,
      },
    );
    return this._connection.model(collection, genericSchema, collection);
  }

  public getModel(collection: string): mongoose.Model<any> {
    return this._getOrCreateModel(normalizeCollectionName(collection));
  }

  /**
   * Translates a raw MongoDB-style query into a structured Mongo filter.
   * 🚀 Ultra Fast-Path: Bypasses translation entirely for simple ID/Token lookups.
   * 🚀 Fused: Direct walk — no intermediate IR objects (symmetry with drizzle-sql-helpers mapQuery).
   */
  private addMongoCondition(out: Record<string, any>, field: string, operator: string, value: any) {
    const mongoOp = MONGO_OP_MAP[operator] || operator;
    let v = value;
    // 🛡️ User input must be regex-escaped: raw interpolation allowed pattern
    // injection ("a.b" matching any char) and ReDoS via crafted patterns.
    if (operator === "$contains") {
      v = new RegExp(escapeRegExp(String(value)), "i");
    } else if (operator === "$ieq") {
      v = new RegExp(`^${escapeRegExp(String(value))}$`, "i");
    } else if (operator === "$nicontains") {
      v = new RegExp(escapeRegExp(String(value)), "i");
    } else if (operator === "$nieq") {
      // `$not` with a regex is valid Mongo and is the exact negation of `$ieq`.
      v = new RegExp(`^${escapeRegExp(String(value))}$`, "i");
    } else if (operator === "$like") {
      // '%' is the only wildcard; every other character is matched literally.
      const parts = String(value).split("%").map(escapeRegExp);
      v = new RegExp("^" + parts.join(".*") + "$", "i");
    }

    if (mongoOp === "$eq" && !(field in out)) {
      out[field] = v;
    } else {
      // Merge with any earlier condition on the same field instead of
      // overwriting: { age: { $eq: 20, $gt: 18 } } must keep BOTH constraints.
      const existing = out[field];
      if (
        existing &&
        typeof existing === "object" &&
        !Array.isArray(existing) &&
        !(existing instanceof RegExp)
      ) {
        existing[mongoOp] = v;
      } else if (existing !== undefined) {
        out[field] = { $eq: existing, [mongoOp]: v };
      } else {
        out[field] = { [mongoOp]: v };
      }
    }
  }

  private addMongoConds(out: Record<string, any>, q: any) {
    if (!q || typeof q !== "object") return;
    for (const key in q) {
      if (!Object.prototype.hasOwnProperty.call(q, key)) continue;
      const value = q[key];

      if (key === "$or" && Array.isArray(value)) {
        const subs: Record<string, any>[] = [];
        for (const sub of value) {
          const sc: Record<string, any> = {};
          this.addMongoConds(sc, sub);
          if (Object.keys(sc).length > 0) subs.push(sc);
        }
        if (subs.length > 0) out["$or"] = subs;
      } else if (key === "$and" && Array.isArray(value)) {
        const subs: Record<string, any>[] = [];
        for (const sub of value) {
          const sc: Record<string, any> = {};
          this.addMongoConds(sc, sub);
          if (Object.keys(sc).length > 0) subs.push(sc);
        }
        if (subs.length > 0) out["$and"] = subs;
      } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        let handled = false;
        for (const subKey in value) {
          if (!Object.prototype.hasOwnProperty.call(value, subKey)) continue;
          if (subKey.startsWith("$")) {
            this.addMongoCondition(out, key, subKey, (value as any)[subKey]);
            handled = true;
          } else {
            const canonical = PORTABLE_OPERATOR_TO_MONGO[subKey];
            if (canonical) {
              this.addMongoCondition(
                out,
                key,
                canonical,
                (value as Record<string, unknown>)[subKey],
              );
              handled = true;
              continue;
            }
            this.addMongoCondition(out, key, "$eq", value);
            handled = true;
            break;
          }
        }
        if (!handled) this.addMongoCondition(out, key, "$eq", value);
      } else {
        this.addMongoCondition(out, key, "$eq", value);
      }
    }
  }

  public mapQuery(query: Record<string, unknown>): Record<string, any> {
    if (!query) return {};

    let count = 0;
    let isSimple = true;

    for (const key in query) {
      count++;
      if (count > 3) {
        isSimple = false;
        break;
      }
      if (key !== "_id" && key !== "token" && key !== "tenantId" && key !== "isDeleted") {
        isSimple = false;
        break;
      }
      // 🛡️ Fast-path values MUST be primitives: an operator object like
      // { token: { $gt: "" } } or { _id: { $where: ... } } would otherwise
      // bypass sanitizeMongoQuery entirely (NoSQL injection / auth bypass).
      const val = query[key];
      if (val !== null && typeof val === "object") {
        // Exception: the exact safeQuery-injected isDeleted filter shape.
        const isSafeQueryShape =
          key === "isDeleted" && !Array.isArray(val) && (val as any).$ne === true;
        if (!isSafeQueryShape) {
          isSimple = false;
          break;
        }
      }
    }

    if (isSimple && count > 0) {
      // Even the primitive-key fast path is sanitized (and cloned so the caller's
      // object is never mutated or returned unsanitized to the driver).
      return sanitizeMongoQuery({ ...query }) as Record<string, any>;
    }

    if (count === 0) return {};

    const result: Record<string, any> = {};
    this.addMongoConds(result, query);
    return sanitizeMongoQuery(result);
  }
}

// --- Merged from connection-options.ts ---

export type MongoCompressor = "zstd" | "snappy";
export type MongoCompressorMode = "auto" | "none" | "explicit";

export interface CompressorSelection {
  mode: MongoCompressorMode;
  requested: MongoCompressor[];
}

export type MongoReadConcern = "local" | "majority" | "snapshot" | "linearizable" | "available";

export interface NormalizedWriteConcern {
  w?: number | "majority";
  j?: boolean;
  wtimeout?: number;
}

export interface MongoConnectionEnv {
  idleTimeoutMs: number;
  heartbeatMs: number;
  compressors: CompressorSelection;
  family?: 4 | 6;
  readConcern?: MongoReadConcern;
  writeConcern?: NormalizedWriteConcern;
  retryWrites?: boolean;
  retryReads?: boolean;
}

export type EnvWarn = (message: string) => void;

/** Driver `W` accepts a replica-set count or the `majority` tag. */
function normalizeW(value: unknown): number | "majority" | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "majority") return "majority";
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
  }
  return undefined;
}

const READ_CONCERNS: ReadonlySet<string> = new Set([
  "local",
  "majority",
  "snapshot",
  "linearizable",
  "available",
]);

const ALLOWED_COMPRESSOR_VALUES: Readonly<Record<string, CompressorSelection>> = Object.freeze({
  auto: { mode: "auto", requested: [] },
  none: { mode: "none", requested: [] },
  zstd: { mode: "explicit", requested: ["zstd"] },
  snappy: { mode: "explicit", requested: ["snappy"] },
  "zstd,snappy": { mode: "explicit", requested: ["zstd", "snappy"] },
});

/**
 * Parses `MONGO_COMPRESSORS` against the documented allowlist. Unknown values
 * log a warning and fall back to `auto` instead of silently picking a mode.
 */
export function parseCompressorSelection(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): CompressorSelection {
  if (raw === undefined || raw.trim() === "") {
    return ALLOWED_COMPRESSOR_VALUES.auto;
  }
  const normalized = raw.trim().toLowerCase();
  const selected = ALLOWED_COMPRESSOR_VALUES[normalized];
  if (!selected) {
    warn(
      `[MongoDB] Invalid MONGO_COMPRESSORS="${raw}" — expected one of: auto, none, zstd, snappy, zstd,snappy. Falling back to auto.`,
    );
    return ALLOWED_COMPRESSOR_VALUES.auto;
  }
  return { mode: selected.mode, requested: [...selected.requested] };
}

/**
 * Parses a non-negative integer environment variable. Rejects empty strings,
 * non-integers, negative values, and non-finite numbers.
 */
export function parseEnvInteger(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  warn: EnvWarn = () => {},
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    warn(`[MongoDB] Invalid ${name}="${raw}" — expected an integer >= ${min}. Using ${fallback}.`);
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min) {
    warn(`[MongoDB] Invalid ${name}="${raw}" — expected an integer >= ${min}. Using ${fallback}.`);
    return fallback;
  }
  return parsed;
}

/** Parses a strict boolean-like environment variable (`true/false`, `1/0`). */
export function parseEnvBoolean(
  raw: string | undefined,
  name: string,
  warn: EnvWarn = () => {},
): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  warn(`[MongoDB] Invalid ${name}="${raw}" — expected true/false or 1/0. Ignoring.`);
  return undefined;
}

/** Parses `MONGODB_FAMILY` (`4` or `6`); unset/invalid means let the driver decide. */
export function parseFamilyEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): 4 | 6 | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim();
  if (normalized === "4") return 4;
  if (normalized === "6") return 6;
  warn(`[MongoDB] Invalid MONGODB_FAMILY="${raw}" — expected 4 or 6. Ignoring.`);
  return undefined;
}

/** Parses `MONGODB_READ_CONCERN` against the supported read-concern levels. */
export function parseReadConcernEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): MongoReadConcern | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (READ_CONCERNS.has(normalized)) return normalized as MongoReadConcern;
  warn(`[MongoDB] Invalid MONGODB_READ_CONCERN="${raw}" — ignoring.`);
  return undefined;
}

/**
 * Normalizes a write-concern hint/env value into the single
 * `{ w, j, wtimeout }` shape used for both MongoDB bulk options (`writeConcern`)
 * and raw collection command options. Driver 7.9 ignores the legacy top-level
 * `w` option on bulk writes, so scalar hints must be wrapped.
 */
export function normalizeWriteConcern(value: unknown): NormalizedWriteConcern | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return { w: value };
  }
  if (typeof value === "string") {
    return normalizeW(value) !== undefined ? { w: normalizeW(value) } : undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) return undefined;

  const record = value as Record<string, unknown>;
  const normalized: NormalizedWriteConcern = {};

  const w = normalizeW(record.w);
  if (w !== undefined) {
    normalized.w = w;
  }

  const journal = record.j ?? record.journal;
  if (typeof journal === "boolean") {
    normalized.j = journal;
  } else if (typeof journal === "string") {
    const lower = journal.trim().toLowerCase();
    if (lower === "true" || lower === "1") normalized.j = true;
    else if (lower === "false" || lower === "0") normalized.j = false;
  }

  const wtimeout = record.wtimeout ?? record.wtimeoutMS;
  const parsedTimeout =
    typeof wtimeout === "number"
      ? wtimeout
      : typeof wtimeout === "string" && /^\d+$/.test(wtimeout.trim())
        ? Number(wtimeout.trim())
        : NaN;
  if (Number.isFinite(parsedTimeout) && parsedTimeout >= 0) {
    normalized.wtimeout = parsedTimeout;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Parses `MONGODB_WRITE_CONCERN` (numeric `w` or a string like `majority`). */
export function parseWriteConcernEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): NormalizedWriteConcern | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  const normalized = normalizeWriteConcern(numeric ?? trimmed);
  if (!normalized) {
    warn(`[MongoDB] Invalid MONGODB_WRITE_CONCERN="${raw}" — ignoring.`);
  }
  return normalized;
}

/** Parses and validates every connection-level MongoDB environment variable once. */
export function parseMongoConnectionEnv(
  env: Record<string, string | undefined>,
  warn: EnvWarn = () => {},
): MongoConnectionEnv {
  return {
    idleTimeoutMs: parseEnvInteger(
      env.MONGODB_IDLE_TIMEOUT_MS,
      "MONGODB_IDLE_TIMEOUT_MS",
      0,
      0,
      warn,
    ),
    // The MongoDB driver rejects heartbeatFrequencyMS below 500ms.
    heartbeatMs: parseEnvInteger(
      env.MONGODB_HEARTBEAT_MS,
      "MONGODB_HEARTBEAT_MS",
      10000,
      500,
      warn,
    ),
    compressors: parseCompressorSelection(env.MONGO_COMPRESSORS, warn),
    family: parseFamilyEnv(env.MONGODB_FAMILY, warn),
    readConcern: parseReadConcernEnv(env.MONGODB_READ_CONCERN, warn),
    writeConcern: parseWriteConcernEnv(env.MONGODB_WRITE_CONCERN ?? env.MONGO_WRITE_CONCERN, warn),
    retryWrites: parseEnvBoolean(env.MONGODB_RETRY_WRITES, "MONGODB_RETRY_WRITES", warn),
    retryReads: parseEnvBoolean(env.MONGODB_RETRY_READS, "MONGODB_RETRY_READS", warn),
  };
}

// ─── System Model Registration ────────────────────────────────────────────────
function registerModel(connection: Connection, name: string, schema: MongooseSchema): void {
  if (!connection.models[name]) {
    connection.model(name, schema);
  }
}

/**
 * Registers all core CMS models on the provided connection.
 * This should be called immediately after connection establishment.
 */
export async function registerSystemModels(connection: Connection): Promise<void> {
  try {
    logger.debug("[MongoDB] Registering system models on connection...");

    // Content Structure
    if (!connection.models.system_content_structure) {
      connection.model("system_content_structure", contentStructureSchema);
      registerContentStructureDiscriminators(connection);
    }

    // Drafts
    registerModel(connection, "content_drafts", draftSchema);

    // Revisions
    registerModel(connection, "content_revisions", revisionSchema);

    // Themes
    registerModel(connection, "system_theme", themeSchema);

    // Widgets (lazy import avoids adapter-core ↔ system-entities ↔ crud-module cycle)
    const { widgetSchema } = await import("./system-entities");
    registerModel(connection, "system_widgets", widgetSchema);

    // Settings & Preferences
    registerModel(connection, "SystemSetting", systemSettingSchema);
    registerModel(connection, "SystemPreferences", systemPreferencesSchema);

    // Outbox Events
    registerModel(connection, "OutboxEvent", outboxSchema);

    // Plugin storage (shared JSON store for plugins)
    registerModel(connection, "PluginStorage", pluginStorageSchema);

    // Website tokens & virtual folders
    registerModel(connection, "WebsiteToken", websiteTokenSchema);
    registerModel(connection, "SystemVirtualFolder", systemVirtualFolderSchema);

    // Multi-tenant organizations & background jobs
    registerModel(connection, "Tenant", tenantSchema);
    registerModel(connection, "svelty_jobs", jobSchema);

    // Media items & folders
    registerModel(connection, "media", mediaSchema);
    registerModel(connection, "media_folders", mediaFolderSchema);

    // Auth collections (indexes provisioned at connect, before the lazy ensureAuth path)
    registerModel(connection, "auth_users", UserSchema);
    registerModel(connection, "auth_sessions", SessionSchema);
    registerModel(connection, "auth_tokens", TokenSchema);
    registerModel(connection, "auth_api_keys", ApiKeySchema);
    registerModel(connection, "auth_roles", roleSchema);

    logger.info("[MongoDB] System models registered successfully.");
  } catch (error) {
    logger.error("[MongoDB] Failed to register system models:", error);
    throw error;
  }
}
