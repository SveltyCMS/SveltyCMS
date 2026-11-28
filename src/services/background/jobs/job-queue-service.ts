/**
 * @file src/services/jobs/job-queue-service.ts
 * @description
 * Database-agnostic background jobs queue service.
 * Respects the IDBAdapter contract to orchestrate asynchronous tasks
 * like image processing, AI enrichment, and bulk operations.
 */

import { getDb } from "@src/databases/db";
import type { Job, DatabaseId } from "@src/databases/db-interface";
import { logger } from "@utils/logger";
import { cleanupTempStore } from "@utils/temp-store";
import { pubSub } from "@src/services/background/pub-sub";
import { withSystemScope } from "@src/databases/system-tenant-scope";

// Static imports — background jobs run outside Vite's request-scoped module runner
import { processMediaHandler } from "./media-jobs";
import { webhookDeliveryHandler } from "./webhook-jobs";
import { importDataHandler } from "./import-jobs";
import { bulkTranslateHandler } from "./translation-jobs";
import { scheduledPublishHandler, sessionCleanupHandler } from "./scheduled-jobs";
import { retentionSweepHandler } from "./retention-sweep";

const HANDLER_IMPORTS: Record<string, () => Promise<JobHandler>> = {
  "process-media": () => Promise.resolve(processMediaHandler),
  "webhook-delivery": () => Promise.resolve(webhookDeliveryHandler),
  "import-data": () => Promise.resolve(importDataHandler),
  "bulk-translate": () => Promise.resolve(bulkTranslateHandler),
  "publish-scheduled": () => Promise.resolve(scheduledPublishHandler),
  "session-cleanup": () => Promise.resolve(sessionCleanupHandler),
  "retention-sweep": () => Promise.resolve(retentionSweepHandler),
};

import { getHardwareProfile } from "@utils/hardware-profile";

export type JobHandler = (payload: any, job: Job) => Promise<void>;

/**
 * Process-wide poller bookkeeping.
 *
 * Lives on `globalThis` because the dev server re-evaluates this module on HMR:
 * every new `JobQueueService` instance used to install its own `setInterval`
 * and start both maintenance ticks from `last* = 0` again. Measured on the dev
 * DB 2026-10-25: 15 leaked pollers produced ~640 `publish-scheduled` rows in 42
 * minutes instead of ~42 (and ~143 `session-cleanup` instead of ~9).
 */
interface JobPollerState {
  interval: ReturnType<typeof setInterval> | null;
  lastScheduleCheck: number;
  lastCleanupCheck: number;
  lastReapCheck: number;
  lastPruneCheck: number;
  lastRetentionSweep: number;
}

const POLLER: JobPollerState = ((
  globalThis as { __SVELTY_JOB_POLLER__?: JobPollerState }
).__SVELTY_JOB_POLLER__ ??= {
  interval: null,
  lastScheduleCheck: 0,
  lastCleanupCheck: 0,
  lastReapCheck: 0,
  lastPruneCheck: 0,
  lastRetentionSweep: 0,
});

class JobQueueService {
  private handlers: Map<string, JobHandler> = new Map();
  private handlerLoaders: Map<string, () => Promise<JobHandler>> = new Map();
  private isProcessing = false;
  private currentRunning = 0;

  // 🧠 HARDWARE-ADAPTIVE concurrency: 50% of detected cores, min 5, max 50 —
  // from the shared boot-time profile so the whole CMS agrees on one number.
  private readonly CONCURRENT_MAX = getHardwareProfile().jobConcurrency;

  constructor() {
    // Register core handlers
    this.handlerLoaders.set("process-media", HANDLER_IMPORTS["process-media"]);
    this.handlerLoaders.set("webhook-delivery", HANDLER_IMPORTS["webhook-delivery"]);
    this.handlerLoaders.set("import-data", HANDLER_IMPORTS["import-data"]);
    this.handlerLoaders.set("bulk-translate", HANDLER_IMPORTS["bulk-translate"]);
    this.handlerLoaders.set("publish-scheduled", HANDLER_IMPORTS["publish-scheduled"]);
    this.handlerLoaders.set("session-cleanup", HANDLER_IMPORTS["session-cleanup"]);
    this.handlerLoaders.set("retention-sweep", HANDLER_IMPORTS["retention-sweep"]);
  }

  /**
   * Register a handler for a specific task type.
   */
  registerHandler(taskType: string, handler: JobHandler) {
    this.handlers.set(taskType, handler);
    logger.debug(`[JobQueue] Registered handler for task: ${taskType}`);
  }

  /**
   * Dispatch a new job to the queue.
   */
  async dispatch(
    taskType: string,
    payload: Record<string, unknown>,
    tenantId?: string,
  ): Promise<string | null> {
    const db = getDb();
    if (!db || !db.system.jobs) {
      // Be quiet about this during initialization - it's expected until the adapter is fully warm
      logger.debug(
        "[JobQueue] Database adapter not ready or jobs not supported. Skipping dispatch.",
      );
      return null;
    }

    try {
      const jobData = {
        taskType,
        payload,
        status: "pending" as const,
        attempts: 0,
        maxAttempts: 3,
        nextRunAt: new Date(),
        tenantId: tenantId as DatabaseId | undefined,
        progress: 0,
        metadata: {},
      };

      const result = await db.system.jobs.create(jobData);
      if (result.success) {
        logger.debug(`[JobQueue] Dispatched job ${result.data._id} of type ${taskType}`);

        // Optional: trigger immediate processing attempt if not already running
        if (!this.isProcessing) {
          // Fire and forget
          this.processNextBatch().catch((err) =>
            logger.error("[JobQueue] Error in immediate process", err),
          );
        }

        return result.data._id;
      }
      throw new Error(result.message);
    } catch (error) {
      logger.error(`[JobQueue] Failed to dispatch job ${taskType}:`, error);
      return null;
    }
  }

  /**
   * Process the next batch of ready jobs.
   */
  async processNextBatch(batchSize = this.CONCURRENT_MAX) {
    if (this.isProcessing) return;
    this.isProcessing = true;

    const db = getDb();
    if (!db || !db.system.jobs) {
      this.isProcessing = false;
      return;
    }

    try {
      // 1. Fetch pending jobs ready to run
      // Only fetch up to the remaining concurrency capacity
      const capacity = Math.max(0, this.CONCURRENT_MAX - this.currentRunning);
      if (capacity === 0) {
        this.isProcessing = false;
        return;
      }

      const readyJobsResult = await db.system.jobs.getNextReady(
        Math.min(batchSize, capacity),
        withSystemScope("scheduler"),
      );
      if (!readyJobsResult.success || !readyJobsResult.data || readyJobsResult.data.length === 0) {
        this.isProcessing = false;
        return;
      }

      const jobs = readyJobsResult.data;

      // 2. Process jobs (don't await them all here to allow concurrency)
      for (const job of jobs) {
        // status-transition jobs belong to the scheduler (see scheduler.ts) —
        // never claim or fail them here, or the scheduler's work gets destroyed.
        // NOTE: `getNextReady` has no task-type/exclusion option, so this poller
        // still receives and skips them. The scheduler now queries with a
        // pushed-down `taskType` filter, so due status-transition rows leave the
        // pending set on its next tick instead of lingering in this batch.
        if (job.taskType === "status-transition") continue;
        this.currentRunning++;
        this.executeJob(job, db)
          .catch((err) => {
            // Vite 8 dev-mode: request-scoped module runner closes between ticks — non-fatal
            if (err.message?.includes("module runner has been closed")) {
              logger.debug(
                `[JobQueue] Module runner closed (Vite 8 dev-mode HMR cycle), job will retry: ${job._id}`,
              );
            } else {
              logger.error(`[JobQueue] Critical error in job ${job._id}:`, err);
            }
          })
          .finally(() => {
            this.currentRunning--;
          });
      }
    } catch (error: any) {
      if (error?.message?.includes("Vite module runner has been closed")) {
        logger.debug("[JobQueue] Vite module runner closed during batch processing, skipping.");
      } else {
        logger.error("[JobQueue] Error during batch processing:", error);
      }
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Ensure job payloads are always delivered as parsed objects regardless of
   * adapter storage format (SQLite stores `svelty_jobs.payload` as TEXT JSON,
   * whereas PostgreSQL/MariaDB/MongoDB return objects directly).
   */
  private normalizePayload(raw: unknown): unknown {
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch (err) {
        logger.debug("[JobQueue] Failed to JSON-parse string job payload; using empty object", err);
        return {};
      }
    }
    return raw ?? {};
  }

  /**
   * Execute a single job and update its state.
   */
  private async executeJob(job: Job, db: any) {
    let handler = this.handlers.get(job.taskType);
    if (!handler && this.handlerLoaders.has(job.taskType)) {
      try {
        handler = await this.handlerLoaders.get(job.taskType)!();
        if (handler) this.handlers.set(job.taskType, handler);
      } catch (err: any) {
        if (err?.message?.includes("Vite module runner has been closed")) {
          return;
        }
        throw err;
      }
    }

    // Mark as running
    if (!job._id) {
      logger.error(`[JobQueue] Cannot execute job: missing _id`, job);
      return;
    }

    // Atomic claim: only take the job if still pending, updating attempts count on success.
    const claimResult = await db.system.jobs.update(
      job._id,
      {
        status: "running",
        attempts: (job.attempts || 0) + 1,
      },
      {
        filter: { _id: job._id, status: "pending" }, // Only update if still pending
      },
    );

    if (!claimResult.success || !claimResult.data) return; // Not claimed (already picked up / failed by another consumer)

    if (!handler) {
      logger.warn(`[JobQueue] No handler found for task type: ${job.taskType}`);
      await db.system.jobs.update(job._id, {
        status: "failed",
        lastError: "No handler registered",
      });
      return;
    }

    const startedAt = Date.now();
    const payload = this.normalizePayload(job.payload);
    const normalizedJob: Job =
      payload === job.payload ? job : { ...job, payload: payload as Record<string, unknown> };
    try {
      logger.debug(`[JobQueue] Executing job ${job._id} (${job.taskType})`);
      await handler(payload, normalizedJob);

      // Mark as completed. `nextRunAt` is intentionally left untouched: the
      // column is NOT NULL on postgres/mariadb (schema default `now()`), so a
      // completed row keeps its last scheduled time. The queue UI renders the
      // completion timestamp for finished jobs instead of that stale value.
      await db.system.jobs.update(job._id, {
        status: "completed",
        progress: 100,
      });
      logger.info(
        `[JobQueue] Job ${job._id} (${job.taskType}) completed in ${Date.now() - startedAt}ms`,
      );
    } catch (error: any) {
      const errMessage = error.message;
      logger.error(`[JobQueue] Job ${job._id} failed:`, error);

      const isPermanent = errMessage.includes("PERMANENT_FAILURE");
      const newAttempts = job.attempts + 1;
      const status = isPermanent || newAttempts >= job.maxAttempts ? "failed" : "pending";

      // Exponential backoff for retry
      const nextRunAt = new Date(Date.now() + 2 ** newAttempts * 1000 * 60);

      await db.system.jobs.update(job._id, {
        status,
        lastError: errMessage,
        nextRunAt: status === "pending" ? nextRunAt : job.nextRunAt,
      });

      // If it's a webhook failure, we might want to emit an event for the UI
      if (job.taskType === "webhook-delivery" && status === "failed") {
        try {
          const webhookPayload = payload as { webhook?: { id?: string } };
          pubSub.publish("webhook:failed", {
            webhookId: webhookPayload?.webhook?.id ?? "",
            deliveryId: job._id as string,
            tenantId: job.tenantId as string,
            error: errMessage,
          });
        } catch {
          // Ignore pubsub errors during job handling
        }
      }
    }
  }

  /**
   * Requeue or fail jobs stuck in `running` past their lease. A crash between
   * the atomic claim and the completion update otherwise leaves a row that no
   * consumer ever retries.
   *
   * @returns Number of jobs whose state was changed.
   */
  async reapStaleRunningJobs(maxAgeMs = 15 * 60_000): Promise<number> {
    const db = getDb();
    if (!db?.system?.jobs) return 0;

    const listed = await db.system.jobs.list({
      status: "running",
      limit: 100,
      ...withSystemScope("scheduler"),
    });
    if (!listed.success || !listed.data?.length) return 0;

    const cutoff = Date.now() - maxAgeMs;
    let reaped = 0;
    for (const job of listed.data) {
      const updatedAt = job.updatedAt ? new Date(job.updatedAt as string).getTime() : 0;
      if (!updatedAt || updatedAt > cutoff) continue;

      const attempts = job.attempts ?? 0;
      const exhausted = attempts >= (job.maxAttempts || 3);
      const result = await db.system.jobs.update(
        job._id,
        exhausted
          ? {
              status: "failed",
              lastError: `Stale running job reaped after ${Math.round(maxAgeMs / 60_000)} min`,
            }
          : {
              status: "pending",
              nextRunAt: new Date(),
              lastError: "Stale running job requeued after lease expiry",
            },
        withSystemScope("scheduler", {
          filter: { _id: job._id, status: "running" },
        }),
      );
      if (result.success) reaped++;
    }
    return reaped;
  }

  /**
   * Start the background polling worker.
   */
  startPolling(intervalMs = 10000) {
    if (POLLER.interval) {
      clearInterval(POLLER.interval);
      POLLER.interval = null;
    }

    // 🧪 PERFORMANCE: Background jobs may be disabled explicitly (DISABLE_JOBS).
    // Benchmark runs keep them enabled — production parity.
    if (process.env.DISABLE_JOBS === "true") {
      logger.info("[JobQueue] Background worker disabled (DISABLE_JOBS)");
      return;
    }

    logger.debug(`[JobQueue] Starting background worker (interval: ${intervalMs}ms)`);
    POLLER.interval = setInterval(() => {
      // 1. Process jobs
      this.processNextBatch().catch((err) => logger.error("[JobQueue] Polling error", err));

      // 2. Scheduled content publishing tick (every 60s)
      const now = Date.now();
      if (now - POLLER.lastScheduleCheck >= 60000) {
        POLLER.lastScheduleCheck = now;
        this.dispatch("publish-scheduled", {}).catch((err) =>
          logger.error("[JobQueue] Failed to dispatch scheduled tick", err),
        );
      }

      // 3. Session/token maintenance tick (every 5 min)
      if (now - POLLER.lastCleanupCheck >= 300000) {
        POLLER.lastCleanupCheck = now;
        this.dispatch("session-cleanup", {}).catch((err) =>
          logger.error("[JobQueue] Failed to dispatch session cleanup", err),
        );
      }

      // 3b. Soft-delete retention & orphaned media sweep (5 min after boot, then every 6h)
      if (POLLER.lastRetentionSweep === 0) {
        POLLER.lastRetentionSweep = now - (6 * 60 * 60_000 - 5 * 60_000);
      } else if (now - POLLER.lastRetentionSweep >= 6 * 60 * 60_000) {
        POLLER.lastRetentionSweep = now;
        this.dispatch("retention-sweep", {}).catch((err) =>
          logger.error("[JobQueue] Failed to dispatch retention sweep", err),
        );
      }

      // 4. Reap jobs whose worker crashed mid-run (every 60s)
      if (now - POLLER.lastReapCheck >= 60000) {
        POLLER.lastReapCheck = now;
        this.reapStaleRunningJobs()
          .then((count) => {
            if (count > 0) logger.warn(`[JobQueue] Reaped ${count} stale running job(s)`);
          })
          .catch((err) => logger.error("[JobQueue] Stale job reaper failed", err));
      }

      // 5. Prune finished job history (every 6h, terminal rows only). Without this
      // the table grows forever at ~1.4k rows/day just from the two maintenance
      // ticks; the page's Clear action stays available for on-demand cleanup.
      if (now - POLLER.lastPruneCheck >= 6 * 60 * 60_000) {
        POLLER.lastPruneCheck = now;
        this.pruneFinishedJobs()
          .then((count) => {
            if (count > 0) logger.debug(`[JobQueue] Pruned ${count} finished job(s)`);
          })
          .catch((err) => logger.error("[JobQueue] Job history prune failed", err));
      }

      // 6. Clean up temp store every ~10 cycles
      // cleanupTempStore is synchronous — never call .catch on its void return
      // (that threw TypeError and crashed the process via uncaughtException).
      if (Math.random() > 0.9) {
        try {
          cleanupTempStore();
        } catch (err) {
          logger.error("[JobQueue] TempStore cleanup error", err);
        }
      }
    }, intervalMs);
    if (typeof (POLLER.interval as any)?.unref === "function") {
      (POLLER.interval as any).unref();
    }
  }

  /**
   * Deletes terminal job rows older than `maxAgeMs` (default 7 days).
   *
   * `system.jobs.cleanup()` only removes `completed` rows — a pending retry or a
   * failed job waiting for an operator is never silently dropped.
   */
  async pruneFinishedJobs(maxAgeMs = 7 * 24 * 60 * 60_000): Promise<number> {
    const db = getDb();
    if (!db?.system?.jobs?.cleanup) return 0;
    const cutoff = new Date(Date.now() - maxAgeMs);
    const result = await db.system.jobs.cleanup(cutoff, withSystemScope("scheduler"));
    return result.success ? result.data : 0;
  }

  /**
   * Stop the background polling worker.
   */
  stopPolling() {
    if (POLLER.interval) {
      clearInterval(POLLER.interval);
      POLLER.interval = null;
      logger.info("[JobQueue] Stopped background worker");
    }
  }
}

export const jobQueue = new JobQueueService();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    jobQueue.stopPolling();
  });
}
