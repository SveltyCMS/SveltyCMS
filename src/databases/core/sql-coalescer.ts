/**
 * @file src/databases/core/sql-coalescer.ts
 * @description
 * Statement coalescing for SQL database adapters: the tick-buffered
 * `StatementCoalescer` that turns concurrent single-row writes into one
 * multi-row statement, and the `SqlCoalescerManager` that wires it to the
 * adapter's insert/update paths.
 *
 * ### Features:
 * - Micro-tick INSERT coalescing per collection
 * - Micro-tick UPDATE coalescing partitioned by collection, column signature, and tenant
 * - Bounded LRU-style eviction for update coalescer instances (UPDATE_COALESCER_MAX = 512)
 * - Fault isolation: a declined/failed batch replays every row through its own
 *   single-statement path (the failing row rejects its caller, siblings commit)
 * - Safe fallback to single-statement execution if multi-row writes fail or decline
 */

import type { BaseEntity, BaseQueryOptions, DatabaseId } from "../db-interface";
import { convertArrayDatesToISO, convertIsoDatesForDrizzleWrite } from "./relational-utils";
import type { RawFindResult } from "./drizzle-sql-helpers";

/** Upper bound on Phase-2 update coalescer cache entries. */
export const UPDATE_COALESCER_MAX = 512;

/**
 * Structural contract required by the coalescing manager from the SQL adapter.
 */
export interface SqlCoalescerContext {
  readonly insertCoalesceWindowMs: number;
  readonly updateCoalesceWindowMs: number;
  readonly persistTimestampsAsDate: boolean;
  readonly convertDatesOptions: Record<string, any>;
  readonly insertReturnsRows: boolean;
  getTable(collection: string): any;
  getDrizzleInstance(options?: BaseQueryOptions): any;
  rawInsertManyReturning<T extends BaseEntity>(
    table: any,
    collection: string,
    batchValues: Record<string, any>[],
    options: BaseQueryOptions,
  ): Promise<T[] | null>;
  rawUpdateManyReturning<T extends BaseEntity>(
    table: any,
    collection: string,
    batch: Array<{ id: DatabaseId; values: Record<string, any>; options: BaseQueryOptions }>,
  ): Promise<T[] | null>;
}

export class SqlCoalescerManager {
  private _insertCoalescers?: Map<string, StatementCoalescer<any>>;
  private _updateCoalescers?: Map<string, StatementCoalescer<any>>;

  constructor(private readonly ctx: SqlCoalescerContext) {}

  public getInsertCoalescer(collection: string): StatementCoalescer<any> {
    if (!this._insertCoalescers) this._insertCoalescers = new Map();
    let coalescer = this._insertCoalescers.get(collection);
    if (!coalescer) {
      coalescer = new StatementCoalescer<any>(
        async (values) => {
          const table = this.ctx.getTable(collection);
          if (!table) return null;
          const rawBatch = await this.ctx.rawInsertManyReturning(table, collection, values, {});
          if (rawBatch !== null) return rawBatch;

          // Multi-row Drizzle fallback if raw path declines
          try {
            const drizzleBatch = this.ctx.persistTimestampsAsDate
              ? values
              : values.map((row) => convertIsoDatesForDrizzleWrite({ ...row }, collection));
            const query = this.ctx.getDrizzleInstance({}).insert(table).values(drizzleBatch);
            if (this.ctx.insertReturnsRows) {
              const results = await (query as any).returning();
              return convertArrayDatesToISO(results as any, {
                ...this.ctx.convertDatesOptions,
                table: collection,
              });
            } else {
              await (query as any);
              return convertArrayDatesToISO(values, {
                ...this.ctx.convertDatesOptions,
                table: collection,
              });
            }
          } catch {
            return null;
          }
        },
        undefined,
        this.ctx.insertCoalesceWindowMs,
      );
      this._insertCoalescers.set(collection, coalescer);
    }
    return coalescer;
  }

  public submitCoalescedInsert<T extends BaseEntity>(
    collection: string,
    values: Record<string, any>,
    runSingle: () => Promise<T>,
  ): Promise<T> {
    return this.getInsertCoalescer(collection).submit(values, runSingle);
  }

  public getUpdateCoalescer(key: string, collection: string): StatementCoalescer<any> {
    if (!this._updateCoalescers) this._updateCoalescers = new Map();
    let coalescer = this._updateCoalescers.get(key);
    if (!coalescer) {
      if (this._updateCoalescers.size >= UPDATE_COALESCER_MAX) {
        const oldest = this._updateCoalescers.keys().next().value;
        if (oldest !== undefined) this._updateCoalescers.delete(oldest);
      }
      coalescer = new StatementCoalescer<any>(
        async (entries) => {
          const table = this.ctx.getTable(collection);
          if (!table) return null;
          const batch = entries as Array<{
            id: DatabaseId;
            values: Record<string, any>;
            options: BaseQueryOptions;
          }>;
          return this.ctx.rawUpdateManyReturning(table, collection, batch);
        },
        undefined,
        this.ctx.updateCoalesceWindowMs,
      );
      this._updateCoalescers.set(key, coalescer);
    }
    return coalescer;
  }

  public submitCoalescedUpdate<T extends BaseEntity>(
    collection: string,
    key: string,
    id: DatabaseId,
    values: Record<string, any>,
    options: BaseQueryOptions,
    runSingle: () => Promise<RawFindResult<T>>,
  ): Promise<RawFindResult<T>> {
    return this.getUpdateCoalescer(key, collection).submit({ id, values, options }, runSingle);
  }

  public clear(): void {
    if (this._insertCoalescers) this._insertCoalescers.clear();
    if (this._updateCoalescers) this._updateCoalescers.clear();
  }
}

// ─── Tick-buffered single-row statement coalescer ───
export interface CoalescedInsertEntry<T = unknown> {
  /** Row values prepared by the adapter (ready for the multi-row statement). */
  values: Record<string, any>;
  /** This row's own single-statement execution (replay/fault path). */
  runSingle: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export type InsertBatchRunner<T = unknown> = (values: Record<string, any>[]) => Promise<T[] | null>;

const defaultSchedule = (drain: () => void): void => {
  if (typeof setImmediate === "function") setImmediate(drain);
  else queueMicrotask(drain);
};

export class StatementCoalescer<T = unknown> {
  private queue: CoalescedInsertEntry<T>[] = [];
  private scheduled = false;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly runBatch: InsertBatchRunner<T>;
  private readonly schedule: (drain: () => void) => void;
  private readonly windowMs: number;
  /** Rows coalesced into multi-row statements (diagnostics/tests). */
  private batchedRows = 0;
  /** Multi-row batches executed (diagnostics/tests). */
  private batchCount = 0;

  constructor(
    runBatch: InsertBatchRunner<T>,
    schedule?: (drain: () => void) => void,
    windowMs = 0,
  ) {
    this.runBatch = runBatch;
    this.schedule = schedule ?? defaultSchedule;
    this.windowMs = Math.max(0, windowMs);
  }

  /** Number of rows currently waiting for the next drain. */
  get pending(): number {
    return this.queue.length;
  }

  /** Diagnostics: rows that skipped the single-statement path. */
  get metrics(): { batchedRows: number; batchCount: number } {
    return { batchedRows: this.batchedRows, batchCount: this.batchCount };
  }

  /** Queue a row and return its own result promise. */
  submit(values: Record<string, any>, runSingle: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ values, runSingle, resolve, reject });
      if (this.queue.length >= 64) {
        this.flushHold();
      } else {
        this.scheduleDrain();
      }
    });
  }

  private scheduleDrain(): void {
    if (this.scheduled || this.holdTimer) return;
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      // Burst-hold window: if multiple rows arrived and a window is configured, hold to accumulate cross-tick arrivals
      if (this.windowMs > 0 && this.queue.length > 1 && !this.holdTimer) {
        this.holdTimer = setTimeout(() => {
          this.holdTimer = null;
          void this.drain();
        }, this.windowMs);
        return;
      }
      void this.drain();
    });
  }

  private flushHold(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.scheduled = false;
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    // One wave only. Holding this drain across the await serialized every
    // insert that arrived during the statement (the concurrent-create
    // regression: N round trips became a queue). The next wave schedules
    // its own drain and runs in parallel with this statement.
    const batch = this.queue.splice(0, this.queue.length);
    if (batch.length === 0) return;
    await this.executeBatch(batch);
  }

  private async executeBatch(batch: CoalescedInsertEntry<T>[]): Promise<void> {
    if (batch.length === 1) {
      await this.settleSingle(batch[0]);
      return;
    }

    try {
      const rows = await this.runBatch(batch.map((entry) => entry.values));
      if (rows === null || rows.length !== batch.length) {
        // Engine declined or partial result — replay per row (fault isolation).
        throw new Error("insert batch declined");
      }
      this.batchedRows += batch.length;
      this.batchCount++;
      for (let i = 0; i < batch.length; i++) {
        batch[i].resolve(rows[i]);
      }
    } catch {
      for (const entry of batch) {
        await this.settleSingle(entry);
      }
    }
  }

  private async settleSingle(entry: CoalescedInsertEntry<T>): Promise<void> {
    try {
      entry.resolve(await entry.runSingle());
    } catch (error) {
      entry.reject(error);
    }
  }
}
