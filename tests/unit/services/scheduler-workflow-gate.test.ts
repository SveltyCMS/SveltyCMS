/**
 * @file tests/unit/services/scheduler-workflow-gate.test.ts
 * @description Both scheduled publish paths must call the review gate before
 * they write `status: "publish"`.
 *
 * WHY: the gate can be bypassed by a path that never asks it. The interactive
 * and bulk paths are covered elsewhere; the two background writers were not:
 * - `scheduledPublishHandler` (`publish-scheduled` job of the job queue) walks
 *   entries whose `_scheduled` time has passed and publishes them as the user
 *   who scheduled them;
 * - the `status-transition` job of `src/services/scheduler.ts` does the same for
 *   one entry.
 * A missing `assertPublishAllowed` call there publishes content that no reviewer
 * ever approved, and nothing in the UI would show it.
 *
 * The assertions are on the WRITE (`db.content.nodes.update` must not be called)
 * and on the persisted job state — a refusal that still writes is invisible to a
 * "did it throw" assertion.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const assertPublishAllowed = vi.hoisted(() => vi.fn());
const getDbMock = vi.hoisted(() => vi.fn());

vi.mock("@utils/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: { assertPublishAllowed },
}));

vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: { trigger: vi.fn() },
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: { invalidateCollection: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("@src/databases/db", () => ({
  getDb: () => getDbMock(),
  dbInitPromise: Promise.resolve(),
}));

vi.mock("@src/databases/tenant-adapter", () => ({
  forTenant: (db: unknown) => db,
}));

vi.mock("@src/databases/system-tenant-scope", () => ({
  withSystemScope: () => ({}),
}));

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  system: { updateService: vi.fn() },
}));

import { scheduledPublishHandler } from "@src/services/background/jobs/scheduled-jobs";
import { startScheduler, stopScheduler } from "@src/services/scheduler";

const ACTOR = {
  _id: "u-scheduler",
  role: "editor",
  isAdmin: false,
  permissions: ["content:publish"],
};

/** One due scheduled entry as `getStructure("flat")` returns it. */
function scheduledNode(overrides: Record<string, unknown> = {}) {
  return {
    _id: "entry-1",
    name: "Hello",
    path: "/posts/hello",
    status: "schedule",
    tenantId: "tenant-1",
    data: { _scheduled: Date.now() - 60_000, _scheduledBy: ACTOR._id, title: "Hello" },
    collectionDef: { _id: "Posts", name: "Posts" },
    ...overrides,
  };
}

function makeDb() {
  return {
    isConnected: () => true,
    content: {
      nodes: {
        getStructure: vi.fn(),
        update: vi.fn().mockResolvedValue({ success: true }),
      },
    },
    auth: { getUserById: vi.fn().mockResolvedValue({ success: true, data: { ...ACTOR } }) },
    system: {
      jobs: {
        list: vi.fn().mockResolvedValue({ success: true, data: [] }),
        update: vi.fn().mockResolvedValue({ success: true, data: {} }),
      },
    },
  };
}

describe("scheduled publish job — review gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assertPublishAllowed.mockReset();
  });

  it("skips the publish when the gate refuses (nothing is written)", async () => {
    const db = makeDb();
    db.content.nodes.getStructure.mockResolvedValue({ success: true, data: [scheduledNode()] });
    getDbMock.mockReturnValue(db);
    assertPublishAllowed.mockRejectedValueOnce(new Error("WORKFLOW_PUBLISH_GATE: review required"));

    await scheduledPublishHandler({}, { _id: "job-1" } as never);

    expect(assertPublishAllowed).toHaveBeenCalledWith(
      "Posts",
      "tenant-1",
      expect.objectContaining({ _id: ACTOR._id }),
      "entry-1",
    );
    expect(db.content.nodes.update).not.toHaveBeenCalled();
  });

  it("publishes the entry when the gate allows it", async () => {
    const db = makeDb();
    db.content.nodes.getStructure.mockResolvedValue({ success: true, data: [scheduledNode()] });
    getDbMock.mockReturnValue(db);

    await scheduledPublishHandler({}, { _id: "job-2" } as never);

    expect(assertPublishAllowed).toHaveBeenCalledTimes(1);
    expect(db.content.nodes.update).toHaveBeenCalledTimes(1);
    const [path, patch] = db.content.nodes.update.mock.calls[0];
    expect(path).toBe("/posts/hello");
    expect(patch.status).toBe("publish");
  });

  it("does not publish (and does not gate) an entry with no scheduling actor", async () => {
    const db = makeDb();
    db.content.nodes.getStructure.mockResolvedValue({
      success: true,
      data: [scheduledNode({ data: { _scheduled: Date.now() - 60_000 } })],
    });
    getDbMock.mockReturnValue(db);

    await scheduledPublishHandler({}, { _id: "job-3" } as never);

    expect(assertPublishAllowed).not.toHaveBeenCalled();
    expect(db.content.nodes.update).not.toHaveBeenCalled();
  });
});

describe("scheduler status-transition job — review gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assertPublishAllowed.mockReset();
  });

  afterEach(() => {
    stopScheduler();
    vi.useRealTimers();
  });

  function dueJob() {
    return {
      _id: "job-9",
      taskType: "status-transition",
      status: "pending",
      attempts: 0,
      tenantId: null,
      nextRunAt: new Date(Date.now() - 5_000).toISOString(),
      payload: {
        collectionId: "Posts",
        entryId: "entry-1",
        targetStatus: "publish",
        entryPath: "/posts/hello",
        scheduledBy: ACTOR._id,
      },
    };
  }

  /**
   * Runs exactly one scheduler poll with fake timers. The first poll is armed on
   * the IDLE interval (30 s), not the fast one — the fast 1 s interval only
   * applies after a poll has found work.
   */
  async function tick(): Promise<void> {
    vi.useFakeTimers();
    await startScheduler();
    await vi.advanceTimersByTimeAsync(30_100);
  }

  it("asks the gate before the status write and leaves the job unfinished when refused", async () => {
    const db = makeDb();
    const job = dueJob();
    db.system.jobs.list.mockResolvedValue({ success: true, data: [job] });
    db.system.jobs.update.mockResolvedValue({ success: true, data: { ...job, status: "running" } });
    getDbMock.mockReturnValue(db);
    assertPublishAllowed.mockRejectedValueOnce(new Error("WORKFLOW_PUBLISH_GATE: review required"));

    await tick();

    expect(assertPublishAllowed).toHaveBeenCalledWith(
      "Posts",
      undefined,
      expect.objectContaining({ _id: ACTOR._id }),
      "entry-1",
    );
    expect(db.content.nodes.update).not.toHaveBeenCalled();

    // The refusal is recorded on the job and it is NOT marked completed: the
    // scheduler retries a transient refusal (attempts < maxAttempts) instead of
    // publishing, and the error text is what an operator sees in the job row.
    const patches = db.system.jobs.update.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    const refusalPatch = patches.find((patch) => typeof patch?.lastError === "string");
    expect(refusalPatch).toBeTruthy();
    expect(String(refusalPatch?.lastError)).toContain("WORKFLOW_PUBLISH_GATE");
    expect(patches.map((patch) => patch?.status)).not.toContain("completed");
  });

  it("publishes and marks the job completed when the gate allows", async () => {
    const db = makeDb();
    const job = dueJob();
    db.system.jobs.list.mockResolvedValue({ success: true, data: [job] });
    db.system.jobs.update.mockResolvedValue({ success: true, data: { ...job, status: "running" } });
    getDbMock.mockReturnValue(db);

    await tick();

    expect(assertPublishAllowed).toHaveBeenCalledTimes(1);
    expect(db.content.nodes.update).toHaveBeenCalledTimes(1);
    expect(db.content.nodes.update.mock.calls[0][1].status).toBe("publish");

    const statuses = db.system.jobs.update.mock.calls.map(
      (call) => (call[1] as Record<string, unknown>)?.status,
    );
    expect(statuses).toContain("completed");
    expect(statuses).not.toContain("failed");
  });
});
