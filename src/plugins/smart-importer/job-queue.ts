/**
 * @file src/plugins/smart-importer/job-queue.ts
 * @description Background job queue integration for large imports.
 *
 * For 100K+ item migrations, offloads processing to a background queue
 * instead of blocking the HTTP request. The UI polls job status via SSE.
 */

import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import type { FieldMapping, SNCEnvelope } from "./types";
import type { IngestionOptions } from "./index.server";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const loadImporterServer = /* @__PURE__ */ lazyModule(() => import("./index.server"));

export type JobStatus = "queued" | "processing" | "completed" | "failed" | "rolled_back";

export interface ImportJob {
  id: string;
  status: JobStatus;
  sourcePlatform: string;
  targetCollection: string;
  totalEntries: number;
  importedCount: number;
  failedCount: number;
  /** Entry-level failure reasons, surfaced by the wizard. */
  failures?: Array<{ externalId: string; title: string; reason: string }>;
  progressPercent: number;
  currentItem: string;
  transactionToken: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

interface QueuedImportWork {
  jobId: string;
  /** Cleared once shifted for processing so the queue holds no envelope reference. */
  envelope: SNCEnvelope | null;
  mappings: FieldMapping[];
  targetCollection: string;
  dbAdapter: unknown;
  options: IngestionOptions;
}

/** Terminal jobs retained for status polling; the oldest are evicted first. */
const MAX_TERMINAL_JOBS = 100;

/** Maximum queued imports awaiting processing; bounds retained SNCEnvelopes. */
const MAX_PENDING_JOBS = 100;

/**
 * In-memory job store (replace with BullMQ/Redis for multi-instance production).
 */
class ImportJobQueue {
  private jobs = new Map<string, ImportJob>();
  private pending: QueuedImportWork[] = [];
  private processing = false;
  private listeners = new Set<(job: ImportJob) => void>();

  private isTerminal(status: JobStatus): boolean {
    return status === "completed" || status === "failed" || status === "rolled_back";
  }

  /** Bounds the job map: non-terminal jobs stay, terminal jobs are capped. */
  private pruneTerminalJobs(): void {
    const terminal = [...this.jobs.entries()].filter(([, job]) => this.isTerminal(job.status));
    const excess = terminal.length - MAX_TERMINAL_JOBS;
    if (excess <= 0) return;
    terminal.sort((a, b) => {
      const aTs = new Date(a[1].completedAt ?? a[1].createdAt).getTime();
      const bTs = new Date(b[1].completedAt ?? b[1].createdAt).getTime();
      return aTs - bTs;
    });
    for (let i = 0; i < excess; i++) {
      this.jobs.delete(terminal[i]![0]);
    }
  }

  /**
   * Enqueues a new import job for background processing.
   * Returns immediately with a job ID for polling.
   */
  enqueue(
    envelope: SNCEnvelope,
    mappings: FieldMapping[],
    targetCollection: string,
    dbAdapter: unknown,
    options: IngestionOptions,
  ): ImportJob {
    this.pruneTerminalJobs();
    const job: ImportJob = {
      id: generateUUID(),
      status: "queued",
      sourcePlatform: envelope.sourcePlatform,
      targetCollection,
      totalEntries: envelope.entries.length,
      importedCount: 0,
      failedCount: 0,
      progressPercent: 0,
      currentItem: "Queued...",
      transactionToken: envelope.transactionToken,
      createdAt: nowISODateString(),
    };

    if (this.pending.length >= MAX_PENDING_JOBS) {
      // Refuse unbounded envelope retention; report a terminal job the caller
      // can already poll instead of silently dropping work.
      job.status = "failed";
      job.error = "Import queue is full. Please retry after current imports finish.";
      job.completedAt = nowISODateString();
      this.jobs.set(job.id, job);
      this.notifyListeners(job);
      this.pruneTerminalJobs();
      return job;
    }

    this.jobs.set(job.id, job);
    this.pending.push({
      jobId: job.id,
      envelope,
      mappings,
      targetCollection,
      dbAdapter,
      options,
    });
    this.notifyListeners(job);

    if (!this.processing) {
      void this.processQueue().catch((err) => {
        logger.error("[JobQueue] Queue processing failed:", err);
      });
    }

    return job;
  }

  getStatus(jobId: string): ImportJob | null {
    return this.jobs.get(jobId) || null;
  }

  subscribe(callback: (job: ImportJob) => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  listJobs(): ImportJob[] {
    this.pruneTerminalJobs();
    return [...this.jobs.values()].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (job && (job.status === "queued" || job.status === "processing")) {
      job.status = "failed";
      job.error = "Cancelled by user";
      this.pending = this.pending.filter((w) => w.jobId !== jobId);
      this.notifyListeners(job);
      this.pruneTerminalJobs();
      return true;
    }
    return false;
  }

  private notifyListeners(job: ImportJob) {
    for (const listener of this.listeners) {
      try {
        listener(job);
      } catch {
        /* listener error is non-critical */
      }
    }
  }

  private async processQueue() {
    if (this.processing) return;
    this.processing = true;
    try {
      let executeUCPIngestion: (typeof import("./index.server"))["executeUCPIngestion"];
      try {
        ({ executeUCPIngestion } = await loadImporterServer());
      } catch (err) {
        // A failed module load must not leave queued envelopes (or the now
        // stuck `processing` flag) retained forever.
        const message = err instanceof Error ? err.message : "Import queue failed to start";
        const abandoned = this.pending;
        this.pending = [];
        for (const work of abandoned) {
          const job = this.jobs.get(work.jobId);
          if (!job || job.status !== "queued") continue;
          job.status = "failed";
          job.error = message;
          job.completedAt = nowISODateString();
          this.notifyListeners(job);
        }
        this.pruneTerminalJobs();
        logger.error("[JobQueue] Failed to load importer module:", err);
        return;
      }

      while (this.pending.length > 0) {
        const work = this.pending.shift()!;
        const job = this.jobs.get(work.jobId);
        if (!job || job.status === "failed") continue;

        const envelope = work.envelope;
        work.envelope = null;
        if (!envelope) continue;

        job.status = "processing";
        job.startedAt = nowISODateString();
        job.totalEntries = envelope.entries.length;
        this.notifyListeners(job);

        try {
          const result = await executeUCPIngestion(
            work.dbAdapter,
            envelope,
            work.mappings,
            work.targetCollection,
            work.options,
            (progress) => {
              job.importedCount = progress.current;
              job.progressPercent =
                progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;
              job.currentItem = progress.currentItem;
              this.notifyListeners(job);
            },
          );

          job.status = "completed";
          job.importedCount = result.imported;
          job.failedCount = result.failed;
          job.failures = result.failures;
          job.progressPercent = 100;
          job.completedAt = nowISODateString();
        } catch (err: unknown) {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : "Unknown error";
          logger.error(`[JobQueue] Job ${job.id} failed:`, err);
        }

        this.notifyListeners(job);
        if (this.isTerminal(job.status)) {
          this.pruneTerminalJobs();
        }
      }
    } finally {
      this.processing = false;
      if (this.pending.length > 0) {
        void this.processQueue().catch((err) => {
          logger.error("[JobQueue] Queue restart failed:", err);
        });
      }
    }
  }
}

export const importJobQueue = new ImportJobQueue();
