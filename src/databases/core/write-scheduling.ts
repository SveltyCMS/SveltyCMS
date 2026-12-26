/**
 * @file src/databases/core/write-scheduling.ts
 * @description Write scheduling for database adapters: the adaptive write
 * coalescer (micro-batch single writes) and the network connection-pool queue
 * gate that bounds concurrency for PostgreSQL/MariaDB pools.
 *
 * ### Features:
 * - Adaptive scheduling: zero-latency microtask flush when idle, micro-batching
 *   concurrent writes up to `maxBatchSize` under load
 * - Per-operation settlement isolation (a failed op never aborts siblings) and
 *   savepoint support for grouped operations
 * - Bounded, fail-fast FIFO queue gate (503 POOL_EXHAUSTED) with re-entrant
 *   permits via AsyncLocalStorage (transactions and nested queries share one)
 * - Adaptive UPDATE lane (`SVELTY_WRITE_COALESCE_UPDATE=1`): an update on an idle
 *   gate skips the coalescer scheduling hop entirely
 * - Observability metrics for batches, coalescing efficiency and gate occupancy
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";

// ─── Adaptive write coalescer ───
/**
 * Coarse write kind for scheduling decisions. Only `update` is latency-sensitive
 * enough to opt out of the scheduling hop (see `SVELTY_WRITE_COALESCE_UPDATE`).
 */
export type WriteOperationKind = "insert" | "update" | "delete" | "other";

export interface PendingWriteOperation<T = unknown> {
  id: number;
  execute: () => Promise<T> | T;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  readonly settled: boolean;
}

export interface WriteCoalescerOptions {
  /** Maximum number of write operations coalesced in a single micro-batch (default 64). */
  maxBatchSize?: number;
  /** Custom scheduler hook (defaults to setImmediate / queueMicrotask). */
  schedule?: (drain: () => void) => void;
  /** Name of the coalescer instance for diagnostic logging. */
  name?: string;
  /** Batch runner callback when multiple operations are coalesced. */
  runBatch?: (operations: PendingWriteOperation[]) => Promise<void>;
}

export interface CoalescerMetrics {
  totalBatches: number;
  totalSingleWrites: number;
  totalCoalescedWrites: number;
  maxBatchSizeSeen: number;
  avgBatchSize: number;
  pendingCount: number;
}

class CoalescedJob<T> implements PendingWriteOperation<T> {
  private isSettled = false;

  constructor(
    readonly id: number,
    readonly execute: () => Promise<T> | T,
    private readonly resolveFn: (value: T) => void,
    private readonly rejectFn: (error: unknown) => void,
  ) {}

  get settled(): boolean {
    return this.isSettled;
  }

  resolve(value: T): void {
    if (this.isSettled) return;
    this.isSettled = true;
    this.resolveFn(value);
  }

  reject(error: unknown): void {
    if (this.isSettled) return;
    this.isSettled = true;
    this.rejectFn(error);
  }
}

export class AdaptiveWriteCoalescer {
  private queue: PendingWriteOperation[] = [];
  private scheduled = false;
  private draining = false;
  private nextOpId = 1;

  private readonly maxBatchSize: number;
  private readonly name: string;
  private readonly scheduleDrainFn: (drain: () => void) => void;
  private readonly customRunBatch?: (operations: PendingWriteOperation[]) => Promise<void>;

  // Metrics
  private totalBatches = 0;
  private totalSingleWrites = 0;
  private totalCoalescedWrites = 0;
  private maxBatchSizeSeen = 0;
  private sumBatchSizes = 0;

  // Re-entrancy tracking
  private readonly asyncLocalStorage = new AsyncLocalStorage<boolean>();

  constructor(options?: WriteCoalescerOptions) {
    this.maxBatchSize = Math.max(1, options?.maxBatchSize ?? 64);
    this.name = options?.name ?? "WriteCoalescer";
    this.customRunBatch = options?.runBatch;

    this.scheduleDrainFn =
      options?.schedule ??
      ((drain) => {
        if (typeof setImmediate !== "undefined") {
          setImmediate(drain);
        } else {
          queueMicrotask(drain);
        }
      });
  }

  /**
   * Submit a write operation for adaptive coalescing.
   * If the current async call stack is already inside a batch execution, runs immediately.
   */
  public submit<T>(execute: () => Promise<T> | T): Promise<T> {
    // Re-entrancy bypass
    if (this.asyncLocalStorage.getStore()) {
      return Promise.resolve(execute());
    }

    return new Promise<T>((resolve, reject) => {
      const job = new CoalescedJob<T>(
        this.nextOpId++,
        execute,
        resolve,
        reject,
      ) as unknown as PendingWriteOperation;

      this.queue.push(job);
      this.triggerDrain();
    });
  }

  /**
   * Number of operations currently waiting in the batch queue.
   */
  public get pending(): number {
    return this.queue.length;
  }

  /**
   * True when nothing is queued, scheduled, or draining — i.e. a submission
   * right now would pay the scheduler hop for no coalescing benefit.
   */
  public isIdle(): boolean {
    return this.queue.length === 0 && !this.scheduled && !this.draining;
  }

  /**
   * Retrieve performance and efficiency metrics.
   */
  public getMetrics(): CoalescerMetrics {
    const totalBatches = this.totalBatches;
    return {
      totalBatches,
      totalSingleWrites: this.totalSingleWrites,
      totalCoalescedWrites: this.totalCoalescedWrites,
      maxBatchSizeSeen: this.maxBatchSizeSeen,
      avgBatchSize: totalBatches > 0 ? Number((this.sumBatchSizes / totalBatches).toFixed(2)) : 0,
      pendingCount: this.queue.length,
    };
  }

  private triggerDrain(): void {
    if (this.scheduled || this.draining) return;
    this.scheduled = true;
    this.scheduleDrainFn(() => {
      this.scheduled = false;
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.maxBatchSize);
        await this.processBatch(batch);
      }
    } finally {
      this.draining = false;
      if (this.queue.length > 0) {
        this.triggerDrain();
      }
    }
  }

  private async processBatch(batch: PendingWriteOperation[]): Promise<void> {
    const batchSize = batch.length;
    this.totalBatches++;
    this.sumBatchSizes += batchSize;
    if (batchSize > this.maxBatchSizeSeen) {
      this.maxBatchSizeSeen = batchSize;
    }

    if (batchSize === 1) {
      this.totalSingleWrites++;
      const single = batch[0]!;
      try {
        const res = await this.asyncLocalStorage.run(true, () => single.execute());
        single.resolve(res);
      } catch (err) {
        single.reject(err);
      }
      return;
    }

    this.totalCoalescedWrites += batchSize;

    // Multi-operation batch
    if (this.customRunBatch) {
      let batchError: unknown;
      try {
        await this.asyncLocalStorage.run(true, () => this.customRunBatch!(batch));
      } catch (err) {
        batchError = err;
      }

      // Safety net: settle any operations left untouched by custom runner
      for (const op of batch) {
        if (!op.settled) {
          op.reject(
            batchError ?? new Error(`[${this.name}] Batch operation unsettled by custom runner`),
          );
        }
      }
      return;
    }

    // Concurrent execution inside coalesced frame with isolated settlement
    await this.asyncLocalStorage.run(true, async () => {
      await Promise.all(
        batch.map(async (op) => {
          try {
            const res = await op.execute();
            op.resolve(res);
          } catch (err) {
            op.reject(err);
          }
        }),
      );
    });
  }
}

// ─── Network DB queue gate ───
export interface NetworkDbQueueGateOptions {
  /** Maximum number of concurrent database operations executing simultaneously. */
  maxConcurrency: number;
  /** Maximum number of requests allowed to wait in the queue. Defaults to 500. */
  maxQueue?: number;
  /** Maximum time (in ms) a request can wait in the queue before timing out. Defaults to 15000ms. */
  timeoutMs?: number;
  /** Name of the database adapter for diagnostic log messages. */
  name?: string;
  /** Whether to enable adaptive micro-batch write coalescing. Defaults to true. */
  enableWriteCoalescing?: boolean;
}

interface QueuedOperation {
  resolve: () => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AdaptiveUpdateMetrics {
  /** Whether `SVELTY_WRITE_COALESCE_UPDATE=1` is active for this gate. */
  enabled: boolean;
  /** Updates that executed without the scheduler hop (idle queue). */
  immediate: number;
  /** Updates that were held because another mutation was already in flight. */
  coalesced: number;
}

export class NetworkDbQueueGate {
  private active = 0;
  private readonly queue: QueuedOperation[] = [];
  private readonly maxConcurrency: number;
  private readonly maxQueue: number;
  private readonly timeoutMs: number;
  private readonly name: string;
  private readonly asyncLocal = new AsyncLocalStorage<boolean>();
  private readonly writeCoalescer: AdaptiveWriteCoalescer | null;
  private readonly adaptiveUpdates: boolean;
  /** `SVELTY_WRITE_COALESCING=1` — coalesce every write (inserts included). */
  private readonly coalesceAllWrites: boolean;
  private immediateUpdates = 0;
  private coalescedUpdates = 0;

  constructor(options: NetworkDbQueueGateOptions) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency);
    this.maxQueue = Math.max(1, options.maxQueue ?? 500);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 15_000);
    this.name = options.name ?? "NetworkDB";
    // Either flag opts into coalescing. The UPDATE flag on its own is enough so
    // an operator does not have to remember two env vars, and it additionally
    // switches updates to the adaptive (no-hop-when-idle) lane.
    const coalescingEnabled =
      process.env.SVELTY_WRITE_COALESCING === "1" ||
      process.env.SVELTY_WRITE_COALESCE_UPDATE === "1";
    this.coalesceAllWrites = process.env.SVELTY_WRITE_COALESCING === "1";
    this.adaptiveUpdates = process.env.SVELTY_WRITE_COALESCE_UPDATE === "1";
    this.writeCoalescer =
      options.enableWriteCoalescing === true && coalescingEnabled
        ? new AdaptiveWriteCoalescer({ name: `${this.name}Coalescer` })
        : null;
  }

  /**
   * Whether the current async execution context already holds an active gate permit.
   */
  public isInsideActiveContext(): boolean {
    return !!this.asyncLocal.getStore();
  }

  /**
   * Acquire an execution slot, run `fn`, and release the slot.
   * If the current asynchronous context already holds an execution slot (e.g. nested calls or transactions),
   * `fn` executes immediately without acquiring a redundant slot.
   */
  public async acquire<T>(fn: () => Promise<T>): Promise<T> {
    // Re-entrancy guard: already inside an active gate slot in this async call chain
    if (this.asyncLocal.getStore()) {
      return fn();
    }

    // Fast path: immediate execution if capacity is available and queue is empty
    if (this.active < this.maxConcurrency && this.queue.length === 0) {
      this.active++;
      try {
        return await this.asyncLocal.run(true, fn);
      } finally {
        this.active--;
        this.dequeue();
      }
    }

    // Queue capacity check: fail fast if queue is saturated
    if (this.queue.length >= this.maxQueue) {
      logger.warn(
        `[${this.name}] Connection queue saturated (${this.queue.length}/${this.maxQueue} waiting, ${this.active}/${this.maxConcurrency} active). Rejecting.`,
      );
      throw new AppError(
        `Database connection queue saturated (${this.name})`,
        503,
        "DB_QUEUE_SATURATED",
      );
    }

    // Enqueue operation
    await new Promise<void>((resolve, reject) => {
      const item: QueuedOperation = {
        resolve: () => {
          if (item.timer) clearTimeout(item.timer);
          resolve();
        },
        reject: (err: Error) => {
          if (item.timer) clearTimeout(item.timer);
          reject(err);
        },
      };

      item.timer = setTimeout(() => {
        const idx = this.queue.indexOf(item);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        item.reject(
          new AppError(
            `Database connection queue acquisition timed out after ${this.timeoutMs}ms (${this.name})`,
            504,
            "DB_QUEUE_TIMEOUT",
          ),
        );
      }, this.timeoutMs);

      this.queue.push(item);
    });

    // 🛡️ The permit was reserved in dequeue() at handoff (active++ happens there)
    // so a concurrent fast-path admission cannot oversubscribe. Do NOT increment
    // here again.
    try {
      return await this.asyncLocal.run(true, fn);
    } finally {
      this.active--;
      this.dequeue();
    }
  }

  /**
   * Resume the next waiting operation if capacity is available.
   */
  private dequeue(): void {
    if (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) {
        // Reserve the slot NOW, at handoff, before the waiter resumes. Otherwise
        // the fast path (active < maxConcurrency && queue empty) could admit a
        // fresh request into the just-vacated slot while the shifted waiter has
        // not yet incremented active, oversubscribing past maxConcurrency.
        this.active++;
        next.resolve();
      }
    }
  }

  /**
   * Coalesce a write operation during high-concurrency bursts.
   * Dispatches immediately when idle; micro-batches when concurrent writers queue.
   *
   * With `SVELTY_WRITE_COALESCE_UPDATE=1`, an UPDATE that finds the queue and
   * the gate completely idle runs immediately: the scheduler hop exists only to
   * batch siblings, and there is no sibling to batch. Once any mutation is in
   * flight/queued, later updates take the coalesced path as before.
   */
  public async coalesceWrite<T>(fn: () => Promise<T>, operation?: WriteOperationKind): Promise<T> {
    if (!this.writeCoalescer) {
      return this.acquire(fn);
    }
    // The UPDATE-only flag must not change insert/delete scheduling: those keep
    // their pre-existing direct `acquire` path unless SVELTY_WRITE_COALESCING=1.
    if (!this.coalesceAllWrites && operation !== "update") {
      return this.acquire(fn);
    }
    if (this.adaptiveUpdates && operation === "update" && this.canAdmitUpdateImmediately()) {
      this.immediateUpdates++;
      return this.acquire(fn);
    }
    if (operation === "update") this.coalescedUpdates++;
    return this.writeCoalescer.submit(() => this.acquire(fn));
  }

  /**
   * No queue, no scheduled drain, no in-flight query, no active permit.
   * `active` counts every gated query (reads included), so an update never
   * jumps ahead of a read that currently holds a connection.
   */
  private canAdmitUpdateImmediately(): boolean {
    return this.active === 0 && this.queue.length === 0 && (this.writeCoalescer?.isIdle() ?? true);
  }

  /**
   * Retrieve write coalescer metrics.
   */
  public getCoalescerMetrics(): CoalescerMetrics | null {
    return this.writeCoalescer ? this.writeCoalescer.getMetrics() : null;
  }

  /**
   * Current metrics for monitoring and diagnostics.
   */
  public getMetrics(): {
    active: number;
    waiting: number;
    maxConcurrency: number;
    maxQueue: number;
    coalescing?: CoalescerMetrics | null;
    adaptiveUpdates?: AdaptiveUpdateMetrics;
  } {
    return {
      active: this.active,
      waiting: this.queue.length,
      maxConcurrency: this.maxConcurrency,
      maxQueue: this.maxQueue,
      coalescing: this.getCoalescerMetrics(),
      adaptiveUpdates: {
        enabled: this.adaptiveUpdates,
        immediate: this.immediateUpdates,
        coalesced: this.coalescedUpdates,
      },
    };
  }

  /**
   * Drain and reject all waiting operations (e.g. during disconnect or shutdown).
   */
  public clear(reason = "Database connection pool closing"): void {
    while (this.queue.length > 0) {
      const op = this.queue.shift();
      if (op) {
        op.reject(new AppError(reason, 503, "DB_CONNECTION_CLOSING"));
      }
    }
  }
}
