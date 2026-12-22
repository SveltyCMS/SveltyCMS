/**
 * @file tests/unit/plugins/smart-importer-job-queue-load-failure.test.ts
 * @description Job queue failure isolation when the importer module cannot load.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@plugins/smart-importer/index.server", () => ({
  get executeUCPIngestion() {
    throw new Error("module load failed");
  },
}));

import { importJobQueue, type ImportJob } from "@plugins/smart-importer/job-queue";

function waitForTerminal(jobId: string): Promise<ImportJob> {
  return new Promise<ImportJob>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Job timed out")), 2000);
    const isTerminal = (status: ImportJob["status"]) =>
      status === "completed" || status === "failed" || status === "rolled_back";
    const current = importJobQueue.getStatus(jobId);
    if (current && isTerminal(current.status)) {
      clearTimeout(timeout);
      resolve(current);
      return;
    }
    const unsubscribe = importJobQueue.subscribe((updated) => {
      if (updated.id === jobId && isTerminal(updated.status)) {
        clearTimeout(timeout);
        unsubscribe();
        resolve(updated);
      }
    });
  });
}

describe("smart-importer job queue load failure", () => {
  it("fails queued jobs and clears the processing flag when the module cannot load", async () => {
    const job = importJobQueue.enqueue(
      {
        sourcePlatform: "csv",
        version: "1.0",
        transactionToken: "txn-load-failure",
        entries: [],
      } as never,
      [],
      "posts",
      null,
      { importMedia: false, overwrite: false, batchSize: 10 } as never,
    );

    const finished = await waitForTerminal(job.id);

    expect(finished.status).toBe("failed");
    expect(finished.error).toBe("module load failed");
    expect(finished.completedAt).toBeTruthy();
    const internals = importJobQueue as unknown as { processing: boolean; pending: unknown[] };
    expect(internals.processing).toBe(false);
    expect(internals.pending).toHaveLength(0);
  });
});
