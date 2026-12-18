/**
 * @file tests/unit/services/outbox-service.test.ts
 * @description Unit tests for transactional outbox helpers and service logic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock DB + pubSub before importing the service
// Use vi.hoisted to ensure variables are initialized before hoisted vi.mock calls
const {
  insertMock,
  insertManyMock,
  findManyMock,
  updateMock,
  deleteManyMock,
  countMock,
  publishMock,
  webhookTriggerMock,
  automationEmitMock,
  dbState,
} = vi.hoisted(() => ({
  insertMock: vi.fn(),
  insertManyMock: vi.fn(),
  findManyMock: vi.fn(),
  updateMock: vi.fn(),
  deleteManyMock: vi.fn(),
  countMock: vi.fn(),
  publishMock: vi.fn(),
  webhookTriggerMock: vi.fn(),
  automationEmitMock: vi.fn(),
  /** Flip to simulate the DB registry being empty (mid-boot / broken boot). */
  dbState: { available: true },
}));

vi.mock("@src/databases/db", () => ({
  getDb: () =>
    dbState.available
      ? {
          crud: {
            insert: insertMock,
            insertMany: insertManyMock,
            findMany: findManyMock,
            update: updateMock,
            deleteMany: deleteManyMock,
            count: countMock,
          },
        }
      : null,
}));

vi.mock("@src/services/background/pub-sub", () => ({
  pubSub: { publish: publishMock },
}));

vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: { trigger: webhookTriggerMock },
}));

vi.mock("@src/services/background/automation/event-bus", () => ({
  eventBus: { emit: automationEmitMock },
}));

vi.mock("@utils/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  isOutboxEventReady,
  outboxBackoffMs,
  outboxService,
  OUTBOX_MAX_ATTEMPTS,
  type OutboxEvent,
} from "@src/services/outbox/outbox-service";
import { logger } from "@utils/logger";

function makeEvent(overrides: Partial<OutboxEvent> = {}): OutboxEvent {
  const now = new Date().toISOString();
  return {
    _id: "evt-1",
    tenantId: "t1",
    eventType: "entry:create",
    aggregateType: "entry",
    aggregateId: "doc-1",
    payload: { hello: "world" },
    status: "pending",
    createdAt: now,
    updatedAt: now,
    attempts: 0,
    ...overrides,
  };
}

describe("outboxBackoffMs / isOutboxEventReady", () => {
  it("computes exponential backoff with cap", () => {
    expect(outboxBackoffMs(0)).toBe(0);
    expect(outboxBackoffMs(1)).toBe(1000);
    expect(outboxBackoffMs(2)).toBe(2000);
    expect(outboxBackoffMs(3)).toBe(4000);
    expect(outboxBackoffMs(20)).toBe(300_000); // capped
  });

  it("marks fresh events ready immediately", () => {
    expect(isOutboxEventReady(makeEvent({ attempts: 0 }))).toBe(true);
  });

  it("skips events still in backoff window", () => {
    const now = Date.now();
    const event = makeEvent({
      attempts: 2,
      updatedAt: new Date(now - 500).toISOString(), // 0.5s ago; need 2s
    });
    expect(isOutboxEventReady(event, now)).toBe(false);
  });

  it("allows events past backoff window", () => {
    const now = Date.now();
    const event = makeEvent({
      attempts: 1,
      updatedAt: new Date(now - 2000).toISOString(), // 2s ago; need 1s
    });
    expect(isOutboxEventReady(event, now)).toBe(true);
  });
});

describe("outboxService.emit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.available = true;
    delete process.env.DISABLE_OUTBOX;
    delete process.env.BENCHMARK;
  });

  it("inserts a pending event via crud", async () => {
    insertManyMock.mockResolvedValue({ success: true, data: [makeEvent()] });

    const result = await outboxService.emit(
      "entry:create",
      "entry",
      "doc-1",
      { title: "Hi" },
      "tenant-a",
    );

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("emit failed");
    expect(result.data.eventType).toBe("entry:create");
    expect(result.data.status).toBe("pending");

    // Buffered emit returns immediately; the bulk flush persists asynchronously
    // on the coalescing timer (OUTBOX_BUFFER_FLUSH_MS = 25ms).
    await vi.waitFor(() => expect(insertManyMock).toHaveBeenCalledTimes(1));
    const [collection, rows] = insertManyMock.mock.calls[0];
    expect(collection).toBe("svelty_outbox");
    expect(rows[0].eventType).toBe("entry:create");
    expect(rows[0].status).toBe("pending");
    expect(rows[0].tenantId).toBe("tenant-a");
    expect(rows[0].attempts).toBe(0);
  });

  it("passes transaction options through to insert", async () => {
    insertMock.mockResolvedValue({ success: true, data: makeEvent() });
    const tx = { db: {} };
    await outboxService.emit("entry:update", "entry", "x", {}, "t", {
      transaction: tx as any,
    });
    expect(insertMock.mock.calls[0][2]).toMatchObject({ transaction: tx });
  });

  it("does not flush inline at 64 events — trailing debounce only", async () => {
    insertManyMock.mockResolvedValue({ success: true, data: [] });
    await new Promise((resolve) => setTimeout(resolve, 60));
    insertManyMock.mockClear();
    for (let i = 0; i < 80; i++) {
      await outboxService.emit("entry:create", "entry", `doc-${i}`, {}, "tenant-burst");
    }
    expect(insertManyMock).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(insertManyMock).toHaveBeenCalled();
    // All 80 events persist in bounded chunks (max 50 per INSERT) — every row
    // is flushed, but no single statement starves the connection pool.
    const calls = insertManyMock.mock.calls as [string, unknown[], unknown][];
    const totalRows = calls.reduce((sum, c) => sum + c[1].length, 0);
    expect(totalRows).toBe(80);
    for (const c of calls) expect(c[1].length).toBeLessThanOrEqual(50);
  });

  it("re-queues only the uncommitted tail when a chunk flush fails", async () => {
    // Chunk 1 (50) commits; chunk 2 (30) fails; the re-flush succeeds.
    insertManyMock
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ success: true, data: [] });
    for (let i = 0; i < 80; i++) {
      await outboxService.emit("entry:create", "entry", `doc-${i}`, {}, "tenant-burst");
    }
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 50 committed + failed chunk → ONLY the 30 uncommitted events are
    // re-queued and flushed again — committed rows are never re-inserted.
    const calls = insertManyMock.mock.calls as [string, unknown[], unknown][];
    expect(insertManyMock).toHaveBeenCalledTimes(3);
    expect((calls[0][1] as unknown[]).length).toBe(50);
    expect((calls[2][1] as unknown[]).length).toBe(30);
  });

  it("skips when DISABLE_OUTBOX is set", async () => {
    process.env.DISABLE_OUTBOX = "true";
    const result = await outboxService.emit("entry:create", "entry", "x", {}, "t");
    expect(result.success).toBe(false);
    expect((result as any).error?.code).toBe("OUTBOX_DISABLED");
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("defers buffered events (never drops) while the DB registry is empty", async () => {
    dbState.available = false;
    try {
      await outboxService.emit("entry:create", "entry", "doc-deferred", {}, "tenant-dbdown");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(insertManyMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("deferring"));
    } finally {
      dbState.available = true;
    }

    // The next emit re-arms the debounce and persists BOTH events — the deferred
    // batch was kept buffered, not silently discarded.
    insertManyMock.mockResolvedValue({ success: true, data: [] });
    await outboxService.emit("entry:create", "entry", "doc-after", {}, "tenant-dbdown");
    await vi.waitFor(() => {
      const calls = insertManyMock.mock.calls as [string, Array<{ aggregateId: string }>][];
      const ids = calls.flatMap((c) => c[1].map((r) => r.aggregateId));
      expect(ids).toContain("doc-deferred");
      expect(ids).toContain("doc-after");
    });
  });
});

describe("outboxService.processBatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DISABLE_OUTBOX;
    delete process.env.BENCHMARK;
    outboxService.stopPolling();
  });

  it("delivers ready events and marks delivered", async () => {
    const event = makeEvent({ attempts: 0 });
    findManyMock.mockResolvedValue({ success: true, data: [event] });
    publishMock.mockResolvedValue(undefined);
    webhookTriggerMock.mockResolvedValue(undefined);
    updateMock.mockResolvedValue({ success: true });

    const stats = await outboxService.processBatch(10);
    expect(stats.delivered).toBe(1);
    expect(stats.processed).toBe(1);
    expect(publishMock).toHaveBeenCalled();
    expect(webhookTriggerMock).toHaveBeenCalledWith("entry:create", event.payload, event.tenantId);
    // The poll reads across tenants as the scheduler-domain capability; a bare
    // findMany is rejected by the tenant guard under MULTI_TENANT (the 5 s
    // stack-trace spam this pins against).
    expect(findManyMock).toHaveBeenCalledWith(
      "svelty_outbox",
      { status: "pending" },
      expect.objectContaining({
        limit: 30,
        systemScope: expect.objectContaining({ kind: "system", reason: "scheduler" }),
      }),
    );
    expect(updateMock).toHaveBeenCalledWith(
      "svelty_outbox",
      event._id,
      expect.objectContaining({ status: "delivered" }),
      expect.objectContaining({
        systemScope: expect.objectContaining({ kind: "system", reason: "scheduler" }),
      }),
    );
  });

  it("bridges an entry event to the automation bus so entry flows trigger (HOOKS-DASH-04)", async () => {
    const event = makeEvent({
      eventType: "entry:update",
      payload: { collection: "posts", id: "doc-1", data: { title: "Hi" }, userId: "u-9" },
    });
    findManyMock.mockResolvedValue({ success: true, data: [event] });
    publishMock.mockResolvedValue(undefined);
    webhookTriggerMock.mockResolvedValue(undefined);
    updateMock.mockResolvedValue({ success: true });

    await outboxService.processBatch(10);

    expect(automationEmitMock).toHaveBeenCalledWith(
      "entry:update",
      expect.objectContaining({
        tenantId: "t1",
        collection: "posts",
        entryId: "doc-1",
        data: { title: "Hi" },
        user: { _id: "u-9" },
      }),
    );
  });

  it("does not bridge config events their services already emit on the automation bus", async () => {
    const event = makeEvent({ eventType: "config.exported", payload: { data: { ok: true } } });
    findManyMock.mockResolvedValue({ success: true, data: [event] });
    publishMock.mockResolvedValue(undefined);
    webhookTriggerMock.mockResolvedValue(undefined);
    updateMock.mockResolvedValue({ success: true });

    await outboxService.processBatch(10);

    expect(automationEmitMock).not.toHaveBeenCalled();
  });

  it("increments attempts and keeps pending on failure", async () => {
    const event = makeEvent({ attempts: 0 });
    findManyMock.mockResolvedValue({ success: true, data: [event] });
    publishMock.mockRejectedValue(new Error("boom"));
    updateMock.mockResolvedValue({ success: true });

    const stats = await outboxService.processBatch(10);
    expect(stats.failed).toBe(1);
    expect(updateMock).toHaveBeenCalledWith(
      "svelty_outbox",
      event._id,
      expect.objectContaining({
        status: "pending",
        attempts: 1,
        lastError: expect.stringContaining("boom"),
      }),
      expect.objectContaining({
        systemScope: expect.objectContaining({ kind: "system", reason: "scheduler" }),
      }),
    );
  });

  it("marks permanently failed after max attempts", async () => {
    const event = makeEvent({ attempts: OUTBOX_MAX_ATTEMPTS - 1 });
    // Make it ready (past backoff)
    event.updatedAt = new Date(Date.now() - 600_000).toISOString();
    findManyMock.mockResolvedValue({ success: true, data: [event] });
    publishMock.mockRejectedValue(new Error("final"));
    updateMock.mockResolvedValue({ success: true });

    await outboxService.processBatch(10);
    expect(updateMock).toHaveBeenCalledWith(
      "svelty_outbox",
      event._id,
      expect.objectContaining({
        status: "failed",
        attempts: OUTBOX_MAX_ATTEMPTS,
      }),
      expect.objectContaining({
        systemScope: expect.objectContaining({ kind: "system", reason: "scheduler" }),
      }),
    );
  });

  it("skips events still in backoff", async () => {
    const event = makeEvent({
      attempts: 3,
      updatedAt: new Date().toISOString(), // just failed
    });
    findManyMock.mockResolvedValue({ success: true, data: [event] });

    const stats = await outboxService.processBatch(10);
    expect(stats.processed).toBe(0);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("waits for an in-flight pass, then runs its own batch (never returns a silent zero)", async () => {
    const first = makeEvent({ _id: "evt-1" });
    const second = makeEvent({ _id: "evt-2" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    findManyMock.mockResolvedValueOnce({ success: true, data: [first] });
    findManyMock.mockResolvedValueOnce({ success: true, data: [second] });
    publishMock.mockImplementationOnce(() => gate);
    publishMock.mockResolvedValue(undefined);
    webhookTriggerMock.mockResolvedValue(undefined);
    updateMock.mockResolvedValue({ success: true });

    // Pass 1 is held open inside _deliverEffects by the publish gate.
    const inFlight = outboxService.processBatch(10);
    await vi.waitFor(() => expect(findManyMock).toHaveBeenCalledTimes(1));

    // A concurrent caller must not get {0,0,0} while the lock is held: it
    // waits for pass 1 and then drains its own backlog.
    const queued = outboxService.processBatch(10);
    let queuedSettled = false;
    void queued.then(() => {
      queuedSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(queuedSettled).toBe(false);

    release();
    const [firstStats, queuedStats] = await Promise.all([inFlight, queued]);
    expect(firstStats).toMatchObject({ processed: 1, delivered: 1, failed: 0 });
    expect(queuedStats).toMatchObject({ processed: 1, delivered: 1, failed: 0 });
    expect(findManyMock).toHaveBeenCalledTimes(2);
    expect(updateMock).toHaveBeenCalledWith(
      "svelty_outbox",
      "evt-2",
      expect.objectContaining({ status: "delivered" }),
      expect.anything(),
    );
  });
});

describe("outboxService.cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes old delivered events", async () => {
    deleteManyMock.mockResolvedValue({ success: true, data: { deletedCount: 3 } });
    const result = await outboxService.cleanup("2020-01-01T00:00:00.000Z");
    expect(result.success).toBe(true);
    expect(deleteManyMock).toHaveBeenCalledWith(
      "svelty_outbox",
      expect.objectContaining({ status: "delivered" }),
      expect.objectContaining({ permanent: true }),
    );
  });
});

describe("outboxService.getPendingCount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("counts system-wide with the branded scope when no tenant is given", async () => {
    countMock.mockResolvedValue({ success: true, data: 7 });
    const count = await outboxService.getPendingCount();
    // Buffered (not yet flushed) events add to the count — the point is that the
    // DB read is not rejected and swallowed to 0.
    expect(count).toBeGreaterThanOrEqual(7);
    expect(countMock).toHaveBeenCalledWith(
      "svelty_outbox",
      { status: "pending" },
      expect.objectContaining({
        systemScope: expect.objectContaining({ kind: "system", reason: "scheduler" }),
      }),
    );
  });

  it("keeps an explicit tenant scoped", async () => {
    countMock.mockResolvedValue({ success: true, data: 2 });
    const count = await outboxService.getPendingCount("tenant-a");
    expect(count).toBeGreaterThanOrEqual(2);
    expect(countMock).toHaveBeenCalledWith(
      "svelty_outbox",
      { status: "pending", tenantId: "tenant-a" },
      { tenantId: "tenant-a" },
    );
  });
});

describe("outboxService immediate processing kick", () => {
  const emptyStats = { processed: 0, delivered: 0, failed: 0 };
  let previousDisableOutbox: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    outboxService.stopPolling();
    previousDisableOutbox = process.env.DISABLE_OUTBOX;
    delete process.env.DISABLE_OUTBOX;
    dbState.available = true;
    insertManyMock.mockResolvedValue({ success: true, data: [] });
    findManyMock.mockResolvedValue({ success: true, data: [] });
    vi.useFakeTimers();
  });

  afterEach(() => {
    outboxService.stopPolling();
    vi.restoreAllMocks();
    vi.useRealTimers();
    dbState.available = true;
    if (previousDisableOutbox === undefined) delete process.env.DISABLE_OUTBOX;
    else process.env.DISABLE_OUTBOX = previousDisableOutbox;
  });

  it("runs exactly one pass after the debounce flush, without the 5s poll tick", async () => {
    // Arm the poller: the kick must beat it, not be it.
    outboxService.startPolling();
    const processSpy = vi.spyOn(outboxService, "processBatch").mockResolvedValue(emptyStats);

    await outboxService.emit("entry:create", "entry", "doc-kick", { title: "Hi" }, "tenant-kick");
    expect(insertManyMock).not.toHaveBeenCalled();
    expect(processSpy).not.toHaveBeenCalled();

    // Fire only the 25ms trailing debounce — 5000ms was never advanced.
    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(insertManyMock).toHaveBeenCalledTimes(1);
    expect(processSpy).toHaveBeenCalledTimes(1);
  });

  it("does not kick while the DB registry is unavailable", async () => {
    const processSpy = vi.spyOn(outboxService, "processBatch").mockResolvedValue(emptyStats);
    dbState.available = false;

    await outboxService.emit("entry:create", "entry", "doc-nodb", {}, "tenant-nodb");
    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(insertManyMock).not.toHaveBeenCalled();
    expect(processSpy).not.toHaveBeenCalled();

    // Drain the deferred buffer so the singleton starts the next file clean.
    dbState.available = true;
    await outboxService.emit("entry:create", "entry", "doc-after-db", {}, "tenant-nodb");
    await vi.advanceTimersByTimeAsync(25);
    expect(insertManyMock).toHaveBeenCalledTimes(1);
  });

  it("does not kick when the flush fails before committing any chunk", async () => {
    const processSpy = vi.spyOn(outboxService, "processBatch").mockResolvedValue(emptyStats);
    let releaseRetry: (() => void) | undefined;
    insertManyMock
      .mockRejectedValueOnce(new Error("boom"))
      // The service immediately retries the uncommitted tail; hold that retry
      // open so the assertion observes only the committed = 0 outcome.
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseRetry = () => resolve({ success: true, data: [] });
          }),
      );

    await outboxService.emit("entry:create", "entry", "doc-fail", {}, "tenant-fail");
    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(insertManyMock).toHaveBeenCalledTimes(2); // failed chunk + held retry
    expect(processSpy).not.toHaveBeenCalled();

    // Release the retry: committed > 0 now schedules a kick, but the assertion
    // above already proved a zero-commit flush never does.
    releaseRetry?.();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  });

  it("does not kick when DISABLE_OUTBOX is set before the flush", async () => {
    const processSpy = vi.spyOn(outboxService, "processBatch").mockResolvedValue(emptyStats);

    await outboxService.emit("entry:create", "entry", "doc-disabled", {}, "tenant-disabled");
    process.env.DISABLE_OUTBOX = "true";
    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    // The buffered batch still persists; only delivery is suppressed.
    expect(insertManyMock).toHaveBeenCalledTimes(1);
    expect(processSpy).not.toHaveBeenCalled();
  });
});
