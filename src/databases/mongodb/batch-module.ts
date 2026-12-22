/**
 * @file src/databases/mongodb/batch-module.ts
 * @description Batch operations module for MongoDB.
 *
 * Features:
 * - Multi-tenant isolation checks on execute() batches (rejects mixed tenantIds)
 * - Unordered bulkWrite / updateMany fast paths for homogeneous/heterogeneous updates
 * - Typed host adapter access without `any`
 */

import type mongoose from "mongoose";
import { DatabaseModule } from "../core/base-adapter";
import { applyTenantFilterToMongoQuery, sameBatchPayload } from "../core/relational-utils";
import { nowISODateString } from "@src/utils/date";
import { normalizeCollectionName } from "./mongodb-utils";
import { normalizeWriteConcern, type NormalizedWriteConcern } from "./connection-options";
import type {
  BaseEntity,
  BaseQueryOptions,
  BatchOperation,
  BatchResult,
  DatabaseError,
  DatabaseId,
  DatabaseResult,
  EntityCreate,
  EntityUpdate,
  IBatchAdapter,
  ICrudAdapter,
  QueryFilter,
} from "../db-interface";
import type { MongoAdapterCore } from "./adapter-core";

interface MongoBatchHost {
  crud: ICrudAdapter;
  getModel?: (collection: string) => mongoose.Model<Record<string, unknown>> | null;
  _getOrCreateModel?: (collection: string) => mongoose.Model<Record<string, unknown>>;
}

function getOperationTenantId<T>(op: BatchOperation<T>): DatabaseId | null | undefined {
  const dataTenant = (op.data as Record<string, unknown> | undefined)?.tenantId;
  const queryTenant = (op.query as Record<string, unknown> | undefined)?.tenantId;
  return (op.tenantId ?? dataTenant ?? queryTenant) as DatabaseId | null | undefined;
}

export class MongoBatchModule extends DatabaseModule<MongoAdapterCore> implements IBatchAdapter {
  private get host(): MongoBatchHost {
    return this.adapter as unknown as MongoBatchHost;
  }

  private resolveModel(collection: string): mongoose.Model<Record<string, unknown>> | null {
    return (
      this.host.getModel?.(collection) ??
      this.host._getOrCreateModel?.(normalizeCollectionName(collection)) ??
      null
    );
  }

  private resolveWriteConcern(options: BaseQueryOptions): NormalizedWriteConcern | undefined {
    const explicit = options.hints?.mongo?.writeConcern;
    if (explicit !== undefined) return normalizeWriteConcern(explicit);
    const env = process.env.MONGO_WRITE_CONCERN || process.env.MONGODB_WRITE_CONCERN;
    if (!env || env.trim() === "") return undefined;
    const trimmed = env.trim();
    const num = Number(trimmed);
    return normalizeWriteConcern(Number.isFinite(num) ? num : trimmed);
  }

  async execute<T>(ops: BatchOperation<T>[]): Promise<DatabaseResult<BatchResult<T>>> {
    // 🛡️ MULTI-TENANT ISOLATION: Reject batches containing mixed tenantIds, and
    // thread the derived scope into every operation (parity with core/batch-module.ts).
    let batchTenantId: DatabaseId | null | undefined;
    let hasBatchTenant = false;
    for (const op of ops) {
      const opTenant = getOperationTenantId(op);
      if (!hasBatchTenant) {
        batchTenantId = opTenant;
        hasBatchTenant = true;
      } else if ((opTenant ?? null) !== (batchTenantId ?? null)) {
        const message = `[SECURITY] Batch contains mixed tenantIds: ${String(batchTenantId ?? null)} vs ${String(opTenant ?? null)}. Cross-tenant coalescing rejected.`;
        return {
          success: false,
          message,
          error: { code: "BATCH_MIXED_TENANTS", message },
        };
      }
    }

    const batchOptions: BaseQueryOptions =
      batchTenantId !== undefined ? { tenantId: batchTenantId } : {};

    const crud = this.host.crud;
    const results = (await Promise.all(
      ops.map((op) => {
        const opId = op.id ?? (op.query as { _id?: DatabaseId } | undefined)?._id;
        switch (op.operation) {
          case "insert":
            return crud.insert<T & BaseEntity>(
              op.collection,
              op.data as EntityCreate<T & BaseEntity>,
              batchOptions,
            );
          case "update":
            return crud.update<T & BaseEntity>(
              op.collection,
              opId as DatabaseId,
              op.data as EntityUpdate<T & BaseEntity>,
              batchOptions,
            );
          case "delete":
            return crud.delete(op.collection, opId as DatabaseId, batchOptions);
          case "upsert":
            return crud.upsert<T & BaseEntity>(
              op.collection,
              (op.query ?? {}) as QueryFilter<T & BaseEntity>,
              op.data as EntityCreate<T & BaseEntity>,
              batchOptions,
            );
        }
      }),
    )) as DatabaseResult<T>[];

    const errors: DatabaseError[] = [];
    for (const r of results) {
      if (!r.success && r.error) errors.push(r.error);
    }

    return {
      success: true as const,
      data: {
        success: results.every((r) => r.success),
        results,
        errors,
        totalProcessed: results.length,
      },
    };
  }

  async bulkInsert<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T[]>> {
    return this.host.crud.insertMany<T>(collection, data, options);
  }

  async bulkUpdate<T extends BaseEntity>(
    collection: string,
    updates: Array<{ id: DatabaseId; data: Partial<T> | Record<string, unknown> }>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    if (!updates.length) {
      return { success: true as const, data: { modifiedCount: 0 } };
    }

    const model = this.resolveModel(collection);

    // 🛡️ TENANT ISOLATION: every write filter is tenant-scoped like crud.update
    // (safeQuery would do the same) — bulk ops must never touch other tenants.

    // Homogeneous payload (status/archive) → one updateMany, not N updateOne ops.
    if (model && sameBatchPayload(updates)) {
      const ids = updates.map((upd) => upd.id);
      const filter = applyTenantFilterToMongoQuery({ _id: { $in: ids } }, options);
      const data = { ...updates[0].data, updatedAt: nowISODateString() } as Record<string, unknown>;
      const { _id: _idOut, createdAt: _createdAt, ...set } = data;
      const writeConcern = this.resolveWriteConcern(options);
      // 🐛 PARITY: `strict: false` keeps undeclared $set paths (dynamic fields);
      // Mongoose's schema default silently dropped them.
      const result = await model.updateMany(
        filter,
        { $set: set },
        { strict: false, ...(writeConcern ? { writeConcern } : {}) },
      );
      return {
        success: true as const,
        data: { modifiedCount: result.modifiedCount ?? -1 },
      };
    }

    // Heterogeneous payloads: one bulkWrite round-trip (~10-50x vs Promise.all).
    if (model && updates.length > 1) {
      const bulkOps = updates.map((upd) => {
        // createdAt is insert-only — never rewrite it through $set.
        const data = { ...upd.data, updatedAt: nowISODateString() } as Record<string, unknown>;
        const { _id: _idOut, createdAt: _createdAt, ...set } = data;
        return {
          updateOne: {
            filter: applyTenantFilterToMongoQuery({ _id: upd.id }, options),
            update: { $set: set },
          },
        };
      });
      const isOrdered = options?.ordered ?? options?.hints?.mongo?.ordered ?? false;
      const writeConcern = this.resolveWriteConcern(options);
      const result = await model.bulkWrite(bulkOps, {
        ordered: isOrdered,
        ...(writeConcern ? { writeConcern } : {}),
        // 🐛 PARITY: bulkWrite casts through the schema by default, which would drop
        // undeclared $set paths (dynamic fields) exactly like the single-row path did.
        strict: false,
      });
      return {
        success: true as const,
        data: { modifiedCount: result.modifiedCount },
      };
    }
    const res = await Promise.all(
      updates.map((upd) =>
        this.host.crud.update<T>(collection, upd.id, upd.data as EntityUpdate<T>, options),
      ),
    );
    return {
      success: true as const,
      data: { modifiedCount: res.filter((r) => r.success).length },
    };
  }

  async bulkDelete(
    collection: string,
    ids: DatabaseId[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ deletedCount: number }>> {
    return this.host.crud.deleteMany<BaseEntity>(
      collection,
      applyTenantFilterToMongoQuery(
        { _id: { $in: ids } },
        options,
      ) as unknown as QueryFilter<BaseEntity>,
      options,
    );
  }

  async bulkUpsert<T extends BaseEntity>(
    collection: string,
    items: Array<Partial<T> & { id?: DatabaseId }>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T[]>> {
    return this.host.crud.upsertMany<T>(
      collection,
      items.map((item) => ({
        query: applyTenantFilterToMongoQuery(
          { _id: item.id },
          options,
        ) as unknown as QueryFilter<T>,
        data: item as unknown as EntityCreate<T>,
      })),
      options,
    ) as Promise<DatabaseResult<T[]>>;
  }
}
