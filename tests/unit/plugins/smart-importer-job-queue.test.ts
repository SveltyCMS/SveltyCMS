/**
 * @file tests/unit/plugins/smart-importer-job-queue.test.ts
 * @description Regression tests for bounded retention in the smart-importer job queue.
 *
 * Features:
 * - terminal jobs are capped; oldest completed/failed entries are pruned
 * - queued envelopes are bounded and released once processing completes
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FieldMapping, SNCEnvelope } from "@plugins/smart-importer/types";
import { importJobQueue, type ImportJob } from "@plugins/smart-importer/job-queue";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("@plugins/smart-importer/index.server", () => ({
  executeUCPIngestion: mocks.execute,
}));

interface QueueInternals {
  jobs: Map<string, ImportJob>;
  pending: unknown[];
  processing: boolean;
}

function makeEnvelope(index: number): SNCEnvelope {
  return {
    sourcePlatform: "csv",
    version: "1.0",
    transactionToken: `txn_queue_${index}`,
    entries: [],
  };
}

const NO_MAPPINGS: FieldMapping[] = [];

function waitForTerminal(jobId: string): Promise<ImportJob> {
  return new Promise<ImportJob>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Job timed out")), 5000);
    let unsubscribe: (() => void) | null = null;
    const finish = (job: ImportJob) => {
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(job);
    };
    const isTerminal = (status: ImportJob["status"]) =>
      status === "completed" || status === "failed" || status === "rolled_back";

    const current = importJobQueue.getStatus(jobId);
    if (current && isTerminal(current.status)) {
      finish(current);
      return;
    }
    unsubscribe = importJobQueue.subscribe((updated) => {
      if (updated.id === jobId && isTerminal(updated.status)) finish(updated);
    });
  });
}

describe("smart-importer job queue retention", () => {
  const internal = importJobQueue as unknown as QueueInternals;

  beforeEach(() => {
    vi.clearAllMocks();
    internal.jobs.clear();
    internal.pending.length = 0;
    internal.processing = false;
    mocks.execute.mockResolvedValue({ imported: 1, failed: 0, failures: [] });
  });

  it("caps retained terminal jobs and evicts the oldest entry", () => {
    const base = 1_700_000_000_000;
    for (let i = 0; i < 105; i++) {
      const id = `terminal-${String(i).padStart(3, "0")}`;
      internal.jobs.set(id, {
        id,
        status: "completed",
        sourcePlatform: "csv",
        targetCollection: "posts",
        totalEntries: 1,
        importedCount: 1,
        failedCount: 0,
        progressPercent: 100,
        currentItem: "Done",
        transactionToken: `txn_${i}`,
        createdAt: new Date(base + i * 1000).toISOString(),
        completedAt: new Date(base + i * 1000 + 500).toISOString(),
      });
    }
    const runningId = "active-job";
    internal.jobs.set(runningId, {
      id: runningId,
      status: "processing",
      sourcePlatform: "csv",
      targetCollection: "posts",
      totalEntries: 1,
      importedCount: 0,
      failedCount: 0,
      progressPercent: 0,
      currentItem: "Running",
      transactionToken: "txn_active",
      createdAt: new Date(base).toISOString(),
    });

    const listed = importJobQueue.listJobs();

    expect(internal.jobs.size).toBe(101); // 100 terminal + 1 non-terminal
    expect(internal.jobs.has(runningId)).toBe(true);
    expect(internal.jobs.has("terminal-000")).toBe(false);
    expect(internal.jobs.has("terminal-104")).toBe(true);
    expect(listed.length).toBe(101);
  });

  it("bounds pending work and releases completed queue envelopes", async () => {
    const accepted: ImportJob[] = [];
    let rejected: ImportJob | null = null;

    for (let i = 0; i < 101; i++) {
      const job = importJobQueue.enqueue(makeEnvelope(i), NO_MAPPINGS, "posts", null, {
        importMedia: false,
        overwrite: false,
        batchSize: 10,
      });
      if (i < 100) accepted.push(job);
      else rejected = job;
    }

    expect(rejected).not.toBeNull();
    expect(rejected?.status).toBe("failed");
    expect(rejected?.error).toMatch(/queue is full/i);
    expect(internal.pending.length).toBeLessThanOrEqual(100);

    const lastAccepted = accepted[accepted.length - 1]!;
    const finished = await waitForTerminal(lastAccepted.id);
    expect(finished.status).toBe("completed");
    expect(mocks.execute).toHaveBeenCalledTimes(100);

    expect(internal.pending.length).toBe(0);
    expect(internal.jobs.size).toBeLessThanOrEqual(100);
    expect(importJobQueue.listJobs().length).toBeLessThanOrEqual(100);
  });

  it("marks a job failed when ingestion throws", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("ingest exploded"));
    const job = importJobQueue.enqueue(makeEnvelope(0), NO_MAPPINGS, "posts", null, {
      importMedia: false,
      overwrite: false,
      batchSize: 10,
    });

    const finished = await waitForTerminal(job.id);

    expect(finished.status).toBe("failed");
    expect(finished.error).toContain("ingest exploded");
    expect(internal.processing).toBe(false);
  });

  it("cancels a queued job and ignores re-entrant processing", async () => {
    internal.processing = true;
    const job = importJobQueue.enqueue(makeEnvelope(0), NO_MAPPINGS, "posts", null, {
      importMedia: false,
      overwrite: false,
      batchSize: 10,
    });

    expect(job.status).toBe("queued");
    expect(importJobQueue.cancel(job.id)).toBe(true);
    expect(importJobQueue.cancel("missing-job")).toBe(false);
    expect(internal.pending).toHaveLength(0);

    await (importJobQueue as unknown as { processQueue: () => Promise<void> }).processQueue();
    expect(mocks.execute).not.toHaveBeenCalled();
    internal.processing = false;
  });
});
