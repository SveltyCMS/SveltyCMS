/**
 * @file src/services/outbox/outbox-service.ts
 * @description
 * Webhook Delivery Queue.
 *
 * A durable, retryable delivery queue that fans content events out to webhooks
 * (and internal pub/sub listeners). Events are enqueued from the write path via
 * `enqueueBuffered` — a synchronous, in-memory push with a trailing debounce and
 * bounded chunked flush, so a content write is NEVER delayed by (and never shares
 * a DB statement with) webhook persistence.
 *
 * ### Why a queue (not a synchronous fan-out)?
 * Webhook delivery is best-effort and must never sit on the content write's
 * critical path: if a webhook endpoint is slow/down, the content write still
 * completes. The queue decouples "record the intent" from "deliver the intent",
 * with exponential backoff for retries.
 *
 * ### Honest scope
 * This is NOT a transactional outbox — there is no atomic same-transaction write
 * of the content row and the delivery row. The buffered path (the production hot
 * path) is fire-and-forget: a crash between the content commit and the queue
 * flush can drop the delivery intent. The `emit({ transaction })` branch exists
 * ONLY to satisfy the testing API's transactional-rollback contract
 * (`testing.ts` → `outbox-rollback`); it is not part of the production write path.
 *
 * ### Features:
 * - buffered, non-blocking enqueue (`enqueueBuffered`)
 * - trailing 25ms debounce + 50-item chunked flush (bounded DB statement size)
 * - immediate post-flush delivery kick (microtask; no 5s poll-tick wait)
 * - exponential backoff for failed deliveries (updatedAt + 2^attempts, capped)
 * - tenant-scoped event isolation
 * - automation trigger bridge (entry/media lifecycle → automation event bus)
 * - integration with webhook delivery pipeline
 * - DISABLE_OUTBOX kill-switch
 */

import { getDb } from "@src/databases/db";
import { generateUUID } from "@src/utils/native-utils";
import { nowISODateString } from "@utils/date";
import { logger } from "@utils/logger";
import { lazyModule } from "@utils/lazy-module";
import { pubSub } from "@src/services/background/pub-sub";
import { eventBus as automationEventBus } from "@src/services/background/automation/event-bus";
import type { AutomationEvent } from "@src/services/background/automation/types";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { isMultiTenantMode } from "@src/utils/security/safe-query";
import type {
  BaseEntity,
  BaseQueryOptions,
  CountOptions,
  DatabaseId,
  DatabaseResult,
} from "@src/databases/db-interface";

/** Cached lazy handle — one module-registry lookup instead of one per event. */
const getWebhookServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/background/webhook-service").then((m) => m.webhookService),
);
/** Independent events are delivered concurrently, bounded to avoid a webhook stampede. */
const OUTBOX_DELIVERY_CONCURRENCY = 10;

/** Run `worker` over `items` with at most `limit` in flight. */
async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Possible delivery statuses for an outbox event */
export type OutboxEventStatus = "pending" | "delivered" | "failed";

/**
 * Schema for an outbox event stored in the outbox table/collection.
 * Written atomically within the same transaction as the triggering data change.
 */
export interface OutboxEvent {
  _id: string;
  tenantId: string | null;
  eventType: string; // e.g. "entry:create", "media:delete"
  aggregateType: string; // e.g. "entry", "media", "webhook"
  aggregateId: string; // the ID of the entity that changed
  payload: unknown; // the event data
  status: OutboxEventStatus;
  createdAt: string; // ISODateString
  deliveredAt?: string; // ISODateString
  attempts: number;
  lastError?: string;
  updatedAt: string; // ISODateString
}

/** Collection/table name where outbox events are stored */
export const OUTBOX_COLLECTION = "svelty_outbox";

/** Max delivery attempts before permanent failure */
export const OUTBOX_MAX_ATTEMPTS = 5;

/** Cap for exponential backoff (5 minutes) */
export const OUTBOX_BACKOFF_CAP_MS = 300_000;

interface DeliveryOutcome {
  event: OutboxEvent;
  ok: boolean;
  error?: string;
}

type RowUpdater = (
  collection: string,
  id: DatabaseId,
  data: Record<string, unknown>,
  options?: BaseQueryOptions,
) => Promise<unknown>;

/**
 * Map from outbox event types to webhook event types.
 * Allows content operations to emit generic outbox events that are
 * automatically fanned out to the correct webhook subscribers.
 */
const OUTBOX_TO_WEBHOOK_EVENT: Record<string, string | undefined> = {
  "entry:create": "entry:create",
  "entry:update": "entry:update",
  "entry:delete": "entry:delete",
  "entry:publish": "entry:publish",
  "entry:unpublish": "entry:unpublish",
  "entry:restore": "entry:restore",
  "media:upload": "media:upload",
  "media:delete": "media:delete",
  "config.exported": "config.exported",
  "config.plan.created": "config.plan.created",
  "config.applied": "config.applied",
  "content.exported": "content.exported",
  "content.import.started": "content.import.started",
  "content.import.completed": "content.import.completed",
  "backup.created": "backup.created",
  "backup.restore.started": "backup.restore.started",
  "backup.restore.completed": "backup.restore.completed",
  "migration.applied": "migration.applied",
  "migration.verified": "migration.verified",
  "migration.failed": "migration.failed",
  "content.sync.started": "content.sync.started",
  "content.sync.completed": "content.sync.completed",
};

/**
 * Outbox events that also trigger automations.
 *
 * Only entry/media lifecycle events: config/content/backup/migration events are
 * emitted on the automation bus by their own services already, so bridging them
 * here would run every matching flow twice. The automation bus is deliberately
 * separate from pubSub / `@utils/event-bus` — these payloads carry entry data and
 * must not reach the SSE wildcard stream.
 */
const OUTBOX_TO_AUTOMATION_EVENT: ReadonlySet<string> = new Set([
  "entry:create",
  "entry:update",
  "entry:delete",
  "entry:publish",
  "entry:unpublish",
  "entry:restore",
  "media:upload",
  "media:delete",
]);

/**
 * Exponential backoff delay after `attempts` failures.
 * attempt 1 → 1s, 2 → 2s, 3 → 4s, … capped at OUTBOX_BACKOFF_CAP_MS.
 */
export function outboxBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0;
  const delay = 1000 * Math.pow(2, attempts - 1);
  return Math.min(OUTBOX_BACKOFF_CAP_MS, delay);
}

/** True if a pending event is past its backoff window and ready to deliver. */
export function isOutboxEventReady(event: OutboxEvent, nowMs = Date.now()): boolean {
  if (event.status !== "pending") return false;
  const attempts = event.attempts || 0;
  if (attempts <= 0) return true;
  const updatedMs = Date.parse(event.updatedAt || event.createdAt || "");
  if (Number.isNaN(updatedMs)) return true;
  return nowMs >= updatedMs + outboxBackoffMs(attempts);
}

/** Exported for write-path early exits (avoid dynamic import when disabled). */
export function isOutboxDisabled(): boolean {
  return process.env.DISABLE_OUTBOX === "true" || process.env.DISABLE_OUTBOX === "1";
}

/**
 * Missing tenant scope check, mirroring `assertTenantContext`: `undefined` and
 * `""` mean "no context" and only fail closed under MULTI_TENANT; `null`
 * (explicit global scope) and non-empty strings are always a scope decision.
 */
function hasMissingTenantContext(tenantId: string | null | undefined): boolean {
  if (!isMultiTenantMode()) return false;
  return tenantId === undefined || tenantId === "";
}

/**
 * Hard cap: force a macrotask flush (never inline on the write tick) so a
 * tight create loop is not serialized behind outbox insertMany on SQLite.
 */
const OUTBOX_BUFFER_HARD_MAX = 512;
/** Trailing idle window — reset on every emit so a write burst becomes one insertMany. */
const OUTBOX_BUFFER_FLUSH_MS = 25;

class OutboxServiceImpl {
  public readonly collectionName = OUTBOX_COLLECTION;

  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private isProcessing = false;
  private processingInFlight: Promise<void> | null = null;
  /** Non-transactional emit buffer — one insertMany instead of N mutex inserts. */
  private emitBuffer: OutboxEvent[] = [];
  private emitFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private emitFlushImmediate: NodeJS.Immediate | NodeJS.Timeout | null = null;
  private emitFlushInFlight: Promise<void> | null = null;

  /**
   * Emit an event to the delivery queue.
   *
   * The production write path uses the buffered fast path (no DB access). The
   * `options.transaction` branch is retained ONLY for the testing API's
   * transactional-rollback contract — it is not part of the hot write path.
   */
  public async emit(
    eventType: string,
    aggregateType: string,
    aggregateId: string,
    payload: unknown,
    tenantId: string | null | undefined,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<OutboxEvent>> {
    if (isOutboxDisabled()) {
      return {
        success: false,
        message: "Outbox disabled",
        error: { code: "OUTBOX_DISABLED", message: "Outbox disabled" },
      };
    }

    // Validate the tenant scope before either path so the buffered fast path
    // returns a graceful result instead of propagating enqueueBuffered's throw.
    // Consistent with assertTenantContext: a missing scope (undefined/"") fails
    // closed only under MULTI_TENANT; null (explicit global) and real strings pass.
    if (hasMissingTenantContext(tenantId)) {
      return {
        success: false,
        message: "Outbox emit requires a resolved tenantId",
        error: { code: "OUTBOX_ERROR", message: "Outbox emit requires a resolved tenantId" },
      };
    }

    // Buffered (non-transactional) fast path FIRST — no DB access. The event id
    // is generated at emit time: it is part of the emit contract (callers and
    // the testing API read event._id) and must equal the id stored at flush.
    if (!options?.transaction) {
      return {
        success: true,
        data: this.enqueueBuffered(eventType, aggregateType, aggregateId, payload, tenantId),
      };
    }

    const now = nowISODateString();
    const db = getDb();
    if (!db) {
      logger.warn("[Outbox] Database not available; event will not be persisted");
      return {
        success: false,
        message: "Database not available",
        error: { code: "OUTBOX_ERROR", message: "Database not available" },
      };
    }

    // Transactional path: must share the caller's txn for atomicity.
    const event: OutboxEvent = {
      _id: generateUUID(),
      tenantId: tenantId === undefined || tenantId === "" ? null : tenantId,
      eventType,
      aggregateType,
      aggregateId: String(aggregateId),
      payload,
      status: "pending",
      createdAt: now,
      attempts: 0,
      updatedAt: now,
    };
    try {
      const result = await db.crud.insert(this.collectionName, event as any, options);
      if (result.success) {
        return {
          success: true,
          data: (result.data as unknown as OutboxEvent) || event,
        };
      }
      return result as DatabaseResult<OutboxEvent>;
    } catch (error: any) {
      logger.error(`[Outbox] Failed to emit ${eventType} event:`, error);
      return {
        success: false,
        message: `Outbox emit failed: ${error.message}`,
        error: { code: "OUTBOX_EMIT_FAILED", message: error.message },
      };
    }
  }

  /**
   * Sync buffer push — no Promise, no DB. Persistence is trailing-debounced
   * so content INSERTs are not serialized behind outbox insertMany.
   */
  public enqueueBuffered(
    eventType: string,
    aggregateType: string,
    aggregateId: string,
    payload: unknown,
    tenantId: string | null | undefined,
  ): OutboxEvent {
    if (hasMissingTenantContext(tenantId)) {
      throw new Error("[Outbox] enqueueBuffered requires a resolved tenantId");
    }
    const now = nowISODateString();
    const event: OutboxEvent = {
      _id: generateUUID(),
      tenantId: tenantId === undefined || tenantId === "" ? null : tenantId,
      eventType,
      aggregateType,
      aggregateId: String(aggregateId),
      payload,
      status: "pending",
      createdAt: now,
      attempts: 0,
      updatedAt: now,
    };
    this.emitBuffer.push(event);
    this.scheduleBufferedFlush();
    return event;
  }

  /** Trailing 25ms debounce; hard-max uses setImmediate (never same-tick insertMany). */
  private scheduleBufferedFlush(): void {
    if (this.emitBuffer.length >= OUTBOX_BUFFER_HARD_MAX) {
      if (this.emitFlushTimer) {
        clearTimeout(this.emitFlushTimer);
        this.emitFlushTimer = null;
      }
      if (this.emitFlushImmediate) return;
      const arm = (fn: () => void): NodeJS.Immediate | NodeJS.Timeout =>
        typeof setImmediate === "function" ? setImmediate(fn) : setTimeout(fn, 0);
      this.emitFlushImmediate = arm(() => {
        this.emitFlushImmediate = null;
        void this.flushEmitBuffer();
      });
      if (
        this.emitFlushImmediate &&
        typeof this.emitFlushImmediate === "object" &&
        "unref" in this.emitFlushImmediate
      ) {
        (this.emitFlushImmediate as NodeJS.Immediate).unref?.();
      }
      return;
    }
    if (this.emitFlushTimer) clearTimeout(this.emitFlushTimer);
    this.emitFlushTimer = setTimeout(() => {
      this.emitFlushTimer = null;
      void this.flushEmitBuffer();
    }, OUTBOX_BUFFER_FLUSH_MS);
    if (typeof this.emitFlushTimer === "object" && "unref" in this.emitFlushTimer) {
      (this.emitFlushTimer as NodeJS.Timeout).unref?.();
    }
  }

  /** Bulk-flush buffered non-transactional outbox events. */
  private async flushEmitBuffer(): Promise<void> {
    if (this.emitFlushInFlight) {
      await this.emitFlushInFlight;
      return;
    }
    if (this.emitBuffer.length === 0) return;

    // The DB registry can be briefly empty mid-boot (or permanently empty in a
    // broken deployment). Deferring keeps the events buffered for the next
    // flush trigger instead of silently dropping them — the buffer cap bounds
    // the memory. The flush latch is NOT taken on this path, so a later
    // enqueue/poll tick retries normally.
    const db = getDb();
    if (!db) {
      logger.warn(
        `[Outbox] Database not available; deferring ${this.emitBuffer.length} buffered event(s)`,
      );
      return;
    }

    const batch = this.emitBuffer;
    this.emitBuffer = [];
    if (this.emitFlushTimer) {
      clearTimeout(this.emitFlushTimer);
      this.emitFlushTimer = null;
    }
    if (this.emitFlushImmediate) {
      if (typeof clearImmediate === "function") {
        clearImmediate(this.emitFlushImmediate as NodeJS.Immediate);
      } else {
        clearTimeout(this.emitFlushImmediate as NodeJS.Timeout);
      }
      this.emitFlushImmediate = null;
    }

    this.emitFlushInFlight = (async () => {
      // Count of events durably committed so a mid-flush failure re-queues ONLY
      // the uncommitted tail — never duplicates already-persisted chunks.
      let committed = 0;
      try {
        // Stamp deferred _ids now — emit() skips crypto on the write path.
        for (const ev of batch) {
          if (!ev._id) ev._id = generateUUID();
        }
        // Outbox events carry their own tenantId per row; the flush is a system
        // capability (scheduler domain) writing across tenants in one batch.
        const systemScope = withSystemScope("scheduler");
        // Bounded statement size (max 50 events per INSERT) so a saturated flush
        // never starves the connection pool — each chunk is a short-lived
        // statement that returns its slot to PostgreSQL/MariaDB between awaits.
        const CHUNK_SIZE = 50;

        for (let i = 0; i < batch.length; i += CHUNK_SIZE) {
          const chunk = batch.slice(i, i + CHUNK_SIZE);
          await db.crud.insertMany(
            this.collectionName,
            chunk as any[],
            { ...systemScope, skipReturning: true } as any,
          );
          committed = i + chunk.length;
        }
        logger.debug(`[Outbox] Bulk-flushed ${batch.length} event(s)`);
      } catch (error: any) {
        logger.error(`[Outbox] Bulk flush failed (${batch.length} events):`, error);
        // Best-effort re-queue of the UNCOMMITTED tail only (cap to avoid
        // unbounded growth under sustained failure) — committed chunks stay
        // persisted and are picked up by the poller, never re-inserted.
        if (committed < batch.length && this.emitBuffer.length < OUTBOX_BUFFER_HARD_MAX * 4) {
          this.emitBuffer.unshift(...batch.slice(committed));
        }
      } finally {
        this.emitFlushInFlight = null;
        // Committed rows are durable — deliver them now instead of waiting for
        // the next poll tick (default 5s). `committed` is the failure guard: a
        // flush that persisted nothing has nothing to kick for.
        this.scheduleImmediateProcessing(committed);
        if (this.emitBuffer.length > 0) void this.flushEmitBuffer();
      }
    })();

    await this.emitFlushInFlight;
  }

  /**
   * Kick one delivery pass right after buffered events are durably committed.
   *
   * Deferred to a microtask so the flush caller (content write path) never pays
   * the processing latency. The kick is skipped when nothing was committed
   * (DB unavailable / first chunk failed), when the outbox is disabled, and
   * when a pass is already running — the latter also suppresses recursion when
   * the flush itself originated inside `processBatch`.
   */
  private scheduleImmediateProcessing(committed: number): void {
    if (committed <= 0 || this.isProcessing || isOutboxDisabled()) return;
    queueMicrotask(() => {
      // Re-check: a poll tick or another kick may have started a pass meanwhile.
      if (this.isProcessing || isOutboxDisabled()) return;
      void this.processBatch().catch((err) =>
        logger.error("[Outbox] Immediate processing kick failed", err),
      );
    });
  }

  /**
   * Process a batch of pending outbox events (FIFO, with exponential backoff skip).
   */
  public async processBatch(
    batchSize = 50,
  ): Promise<{ processed: number; delivered: number; failed: number }> {
    const empty = { processed: 0, delivered: 0, failed: 0 };
    // Wait for any in-flight pass (background kick or poll tick) instead of
    // returning silent zeros, so concurrent callers drain their own batch.
    while (this.isProcessing) {
      if (this.processingInFlight) {
        await this.processingInFlight;
      } else {
        await Promise.resolve();
      }
    }
    this.isProcessing = true;

    let resolveInFlight!: () => void;
    this.processingInFlight = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });

    const db = getDb();
    if (!db) {
      this.isProcessing = false;
      this.processingInFlight = null;
      resolveInFlight();
      logger.debug("[Outbox] processBatch skipped: database not available");
      return empty;
    }

    // Buffered emits must reach the DB before this tick processes events —
    // otherwise events emitted milliseconds ago are invisible to the batch.
    if (this.emitFlushInFlight) {
      await this.emitFlushInFlight;
    }
    if (this.emitBuffer.length > 0) {
      await this.flushEmitBuffer();
    }

    let delivered = 0;
    let failed = 0;
    let processed = 0;

    try {
      // Over-fetch so backoff-skipped events don't starve the batch
      const pendingEvents = await this._fetchPending(db, batchSize * 3);
      const ready = pendingEvents.filter((e) => isOutboxEventReady(e)).slice(0, batchSize);
      if (ready.length === 0) return empty;

      // Independent events fan out concurrently; status persistence is batched below.
      const outcomes = await runWithConcurrency(ready, OUTBOX_DELIVERY_CONCURRENCY, (event) =>
        this._deliverEffects(event),
      );

      const stamp = nowISODateString();
      const updates: Array<{ id: DatabaseId; data: Record<string, unknown> }> = [];

      for (const outcome of outcomes) {
        processed += 1;
        if (outcome.ok) {
          delivered += 1;
          updates.push({
            id: outcome.event._id as unknown as DatabaseId,
            data: { status: "delivered", deliveredAt: stamp, updatedAt: stamp },
          });
          logger.debug(`[Outbox] Delivered ${outcome.event.eventType} event ${outcome.event._id}`);
          continue;
        }

        failed += 1;
        const newAttempts = (outcome.event.attempts || 0) + 1;
        const isFinal = newAttempts >= OUTBOX_MAX_ATTEMPTS;
        updates.push({
          id: outcome.event._id as unknown as DatabaseId,
          data: {
            status: isFinal ? "failed" : "pending",
            attempts: newAttempts,
            lastError: outcome.error,
            updatedAt: stamp,
          },
        });

        if (isFinal) {
          logger.error(
            `[Outbox] Event ${outcome.event._id} permanently failed after ${newAttempts} attempts`,
          );
        } else {
          logger.warn(
            `[Outbox] Event ${outcome.event._id} delivery failed (attempt ${newAttempts}, next in ~${outboxBackoffMs(newAttempts)}ms)`,
          );
        }
      }

      await this._persistOutcomes(db, updates);
    } catch (error) {
      logger.error("[Outbox] Batch processing error:", error);
    } finally {
      this.isProcessing = false;
      this.processingInFlight = null;
      resolveInFlight();
    }

    return { processed, delivered, failed };
  }

  /** Flush any buffered emits and wait for any in-flight processing pass to settle. */
  public async waitForIdle(): Promise<void> {
    for (let pass = 0; pass < 5; pass++) {
      if (this.emitFlushTimer) {
        clearTimeout(this.emitFlushTimer);
        this.emitFlushTimer = null;
      }
      if (this.emitFlushInFlight) {
        await this.emitFlushInFlight;
      }
      if (this.emitBuffer.length > 0) {
        await this.flushEmitBuffer();
      }
      // Allow any microtask scheduled by `scheduleImmediateProcessing` to start
      await Promise.resolve();
      if (this.processingInFlight) {
        await this.processingInFlight;
      }
      if (
        !this.isProcessing &&
        !this.emitFlushInFlight &&
        !this.processingInFlight &&
        this.emitBuffer.length === 0
      ) {
        break;
      }
    }
  }

  private async _fetchPending(
    db: NonNullable<ReturnType<typeof getDb>>,
    limit: number,
  ): Promise<OutboxEvent[]> {
    // Scheduler-domain system capability, same contract as `flushEmitBuffer`:
    // the poller reads pending events across tenants in one batch (each row
    // carries its own tenantId, which `_deliverEffects` forwards to webhooks).
    // Without the branded scope the tenant guard rejects this read in
    // MULTI_TENANT mode and the 5 s poll logged a stack trace on every tick.
    const result = (await db.crud.findMany(this.collectionName, { status: "pending" } as any, {
      ...withSystemScope("scheduler"),
      limit,
      sort: { createdAt: "asc" },
    })) as unknown as DatabaseResult<OutboxEvent[]>;

    return result.success && result.data ? result.data : [];
  }

  /**
   * Deliver a single event's side effects (pub/sub + webhook fan-out).
   *
   * Status persistence is deliberately NOT part of this method: `processBatch`
   * collects every outcome and writes them in one bulk update per batch.
   */
  private async _deliverEffects(event: OutboxEvent): Promise<DeliveryOutcome> {
    try {
      // 1. Internal pub/sub for automations / listeners
      await pubSub.publish(
        "outbox:event" as any,
        {
          eventId: event._id,
          eventType: event.eventType,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          payload: event.payload,
          tenantId: event.tenantId,
        } as any,
      );

      // 2. Automation triggers (entry/media lifecycle). The dedicated automation
      // bus, not pubSub: automations listen there and the payload may contain
      // entry data, which must never reach the SSE wildcard stream.
      if (OUTBOX_TO_AUTOMATION_EVENT.has(event.eventType)) {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        automationEventBus.emit(event.eventType as AutomationEvent, {
          tenantId: event.tenantId ?? "global",
          collection: typeof payload.collection === "string" ? payload.collection : undefined,
          entryId: event.aggregateId,
          data: (payload.data as Record<string, unknown> | null | undefined) ?? undefined,
          user:
            payload.userId === undefined || payload.userId === null
              ? undefined
              : { _id: String(payload.userId) },
        });
      }

      // 3. Webhook fan-out for mapped event types
      const webhookEvent = OUTBOX_TO_WEBHOOK_EVENT[event.eventType];
      if (webhookEvent) {
        const webhookService = await getWebhookServiceLazy();
        await webhookService.trigger(webhookEvent as any, event.payload, event.tenantId ?? "");
      }

      return { event, ok: true };
    } catch (error) {
      return {
        event,
        ok: false,
        error: String((error as { message?: unknown })?.message ?? error).slice(0, 500),
      };
    }
  }

  /**
   * Persist delivery outcomes for a batch: one `bulkUpdate` when the adapter
   * exposes it, otherwise the per-row `crud.update` fallback.
   */
  private async _persistOutcomes(
    db: NonNullable<ReturnType<typeof getDb>>,
    updates: Array<{ id: DatabaseId; data: Record<string, unknown> }>,
  ): Promise<void> {
    if (updates.length === 0) return;

    // Per-row status updates are the poller's own bookkeeping on rows it just
    // read — same scheduler-domain capability as the fetch, so the guard does
    // not reject them under MULTI_TENANT.
    const systemScope = withSystemScope("scheduler");

    if (typeof db.batch?.bulkUpdate === "function") {
      const result = await db.batch.bulkUpdate(
        this.collectionName,
        updates as unknown as Array<{ id: DatabaseId; data: Partial<BaseEntity> }>,
        systemScope,
      );
      if (result.success) return;
      logger.warn("[Outbox] Bulk status update failed; falling back to per-event updates", {
        message: result.message,
      });
    }

    const updateRow = db.crud.update as unknown as RowUpdater;
    await Promise.all(
      updates.map((update) => updateRow(this.collectionName, update.id, update.data, systemScope)),
    );
  }

  /** Start the background polling worker. */
  public startPolling(intervalMs = 5000): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
    }

    if (isOutboxDisabled()) {
      logger.info("[Outbox] Background polling disabled (benchmark/disabled mode)");
      return;
    }

    logger.info(`[Outbox] Starting background polling (interval: ${intervalMs}ms)`);
    this.pollInterval = setInterval(() => {
      this.processBatch().catch((err) => logger.error("[Outbox] Polling error", err));
    }, intervalMs);

    if (this.pollInterval && "unref" in this.pollInterval) {
      this.pollInterval.unref();
    }
  }

  /** Stop the background polling worker. */
  public stopPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      logger.info("[Outbox] Stopped background polling");
    }
  }

  /** Delete delivered events older than the given ISO timestamp. */
  public async cleanup(olderThan: string): Promise<DatabaseResult<{ deletedCount: number }>> {
    const db = getDb();
    if (!db) {
      return {
        success: false,
        message: "Database not available",
        error: { code: "OUTBOX_ERROR", message: "Database not available" },
      };
    }

    try {
      // System-wide maintenance sweep over delivered rows (no per-tenant
      // caller) — needs the branded scope under MULTI_TENANT.
      const result = await db.crud.deleteMany(
        this.collectionName,
        {
          status: "delivered",
          deliveredAt: { $lt: olderThan } as any,
        } as any,
        { permanent: true, ...withSystemScope("scheduler") },
      );
      return result as DatabaseResult<{ deletedCount: number }>;
    } catch (error: any) {
      logger.error("[Outbox] Cleanup error:", error);
      return {
        success: false,
        message: error.message,
        error: { code: "OUTBOX_CLEANUP_FAILED", message: error.message },
      };
    }
  }

  /** Pending event count for health / monitoring — includes buffered (not yet flushed) events. */
  public async getPendingCount(tenantId?: string): Promise<number> {
    const db = getDb();
    if (!db) return 0;

    const filter: Record<string, unknown> = { status: "pending" };
    if (tenantId) filter.tenantId = tenantId;

    // Events sitting in the bulk-flush buffer are pending too — count them so
    // health checks and monitoring see the true backlog.
    const bufferedCount = tenantId
      ? this.emitBuffer.filter((e) => e.tenantId === tenantId).length
      : this.emitBuffer.length;

    try {
      // An explicit tenant scopes the count; a system-wide count (health
      // checks) needs the branded scope under MULTI_TENANT — a bare count()
      // is rejected by the tenant guard and read as 0.
      const countOptions: CountOptions = tenantId
        ? { tenantId: tenantId as DatabaseId }
        : withSystemScope("scheduler");
      const result = await db.crud.count(this.collectionName, filter as any, countOptions);
      return (result.success ? (result.data ?? 0) : 0) + bufferedCount;
    } catch {
      return bufferedCount;
    }
  }
}

// Singleton export
export const outboxService = new OutboxServiceImpl();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    outboxService.stopPolling();
  });
}
export type OutboxService = OutboxServiceImpl;
