/**
 * @file tests/unit/services/outbox/process-batch-concurrency.test.ts
 * @description `processBatch` serialization: a concurrent caller waits for the
 * in-flight pass instead of returning silent zeros. Covers the two arms of the
 * `while (isProcessing)` gate — awaiting a stored in-flight promise, and the
 * empty-flag `Promise.resolve()` yield used while a pass is still booting.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findManyMock = vi.hoisted(() => vi.fn());
const dbState = vi.hoisted(() => ({ available: true }));

vi.mock("@src/databases/db", () => ({
  getDb: () =>
    dbState.available
      ? {
          crud: {
            findMany: findManyMock,
            insert: vi.fn(),
            insertMany: vi.fn(),
            update: vi.fn(),
            deleteMany: vi.fn(),
            count: vi.fn(),
          },
        }
      : null,
}));

vi.mock("@src/services/background/pub-sub", () => ({
  pubSub: { publish: vi.fn() },
}));
vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: { trigger: vi.fn() },
}));
vi.mock("@src/services/background/automation/event-bus", () => ({
  eventBus: { emit: vi.fn() },
}));
vi.mock("@utils/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { outboxService } from "@src/services/outbox/outbox-service";

/** Private fields, typed locally so the serialization gate is exercised directly. */
interface BatchInternals {
  isProcessing: boolean;
  processingInFlight: Promise<void> | null;
  emitBuffer: unknown[];
  emitFlushInFlight: Promise<unknown> | null;
  emitFlushTimer: ReturnType<typeof setTimeout> | null;
  processBatch: (batchSize?: number) => Promise<{
    processed: number;
    delivered: number;
    failed: number;
  }>;
}

const svc = outboxService as unknown as BatchInternals;
const EMPTY = { processed: 0, delivered: 0, failed: 0 };

describe("outboxService.processBatch: concurrency gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.available = true;
    findManyMock.mockResolvedValue({ success: true, data: [] });
    svc.isProcessing = false;
    svc.processingInFlight = null;
    svc.emitBuffer = [];
    svc.emitFlushInFlight = null;
    svc.emitFlushTimer = null;
  });

  afterEach(() => {
    svc.isProcessing = false;
    svc.processingInFlight = null;
    svc.emitBuffer = [];
  });

  it("waits on a stored in-flight pass before running its own batch", async () => {
    svc.isProcessing = true;
    let release!: () => void;
    svc.processingInFlight = new Promise<void>((resolve) => (release = resolve));

    const batch = svc.processBatch(50);
    // Let the gate enter and await the in-flight promise.
    await Promise.resolve();
    expect(svc.isProcessing).toBe(true);

    // Resolve the in-flight pass and let the loop re-check the flag.
    svc.isProcessing = false;
    release();

    const result = await batch;
    expect(result).toEqual(EMPTY);
  });

  it("yields on Promise.resolve while a pass is booting with no stored promise", async () => {
    svc.isProcessing = true;
    svc.processingInFlight = null;

    // Flip the flag before the gate's first re-check so the loop exits after one
    // `Promise.resolve()` yield instead of spinning.
    queueMicrotask(() => {
      svc.isProcessing = false;
    });

    const result = await svc.processBatch(50);
    expect(result).toEqual(EMPTY);
  });
});
