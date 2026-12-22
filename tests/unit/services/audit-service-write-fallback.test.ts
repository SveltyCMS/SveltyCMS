/**
 * @file tests/unit/services/audit-service-write-fallback.test.ts
 * @description Audit store write-path fallbacks: bulkInsert and per-entry insert
 * adapters, concurrent-fork re-chain recovery with every row already stored,
 * SIEM dispatch dedupe/failure isolation, and MariaDB id-first pagination.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  adapter: {
    type: "mongodb",
    crud: {} as Record<string, unknown>,
    batch: {} as Record<string, unknown>,
  },
  enqueueSiem: vi.fn(async (_entry: unknown) => {}),
}));

vi.mock("@src/databases/db", () => ({ dbAdapter: mocks.adapter }));
vi.mock("@src/services/security/audit-siem", () => ({
  enqueueAuditSiemEvent: mocks.enqueueSiem,
}));

vi.unmock("@src/services/security/audit-service");

import { AuditService } from "@src/services/security/audit-service";
import { auditChainService } from "@src/services/audit-chain";

function makeService(): AuditService {
  return new AuditService({ flushIntervalMs: 60_000, microBatchMs: 60_000 });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.adapter.type = "mongodb";
  mocks.adapter.crud = {};
  mocks.adapter.batch = {};
  mocks.enqueueSiem.mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AuditService store adapter fallbacks", () => {
  it("uses batch.bulkInsert when crud.insertMany is unavailable", async () => {
    const bulkInsert = vi.fn().mockResolvedValue({ success: true });
    mocks.adapter.batch = { bulkInsert };
    const service = makeService();

    const persisted = await (
      service as unknown as {
        insertBatch: (entries: unknown[]) => Promise<boolean>;
      }
    ).insertBatch([{ _id: "audit-1" }]);

    expect(persisted).toBe(true);
    expect(bulkInsert).toHaveBeenCalledWith("auditLogs", [{ _id: "audit-1" }]);
    await service.shutdown();
  });

  it("falls back to per-entry crud.insert when no bulk writer exists", async () => {
    const insert = vi.fn().mockResolvedValue({ success: true });
    mocks.adapter.crud = { insert };
    const service = makeService();

    const persisted = await (
      service as unknown as {
        insertBatch: (entries: unknown[]) => Promise<boolean>;
      }
    ).insertBatch([{ _id: "audit-1" }, { _id: "audit-2" }]);

    expect(persisted).toBe(true);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenCalledWith("auditLogs", { _id: "audit-1" });
    await service.shutdown();
  });
});

describe("AuditService flush recovery and SIEM forwarding", () => {
  it("commits checkpoints and advances when a fork retry finds every row stored", async () => {
    const insertMany = vi.fn().mockRejectedValue(new Error("fork conflict"));
    const findMany = vi.fn().mockResolvedValue({
      success: true,
      data: [{ _id: "audit-1" }],
    });
    mocks.adapter.crud = { insertMany, findMany };
    vi.spyOn(auditChainService, "currentHead").mockResolvedValue("winning-head");
    const commitCheckpoint = vi
      .spyOn(auditChainService, "commitCheckpoint")
      .mockResolvedValue(undefined as never);
    const service = makeService();
    const forwardSpy = vi
      .spyOn(
        service as unknown as { forwardBatchToSiem: (entries: unknown[]) => void },
        "forwardBatchToSiem",
      )
      .mockImplementation(() => {});
    const entry = {
      _id: "audit-1",
      action: "update",
      tenantId: "tenant-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      details: {},
      previousHash: "stale-head",
      chainHash: "hash-1",
    };
    (service as unknown as { buffer: unknown[] }).buffer = [entry];

    await service.flush();

    expect(insertMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalled();
    expect(commitCheckpoint).toHaveBeenCalled();
    expect(forwardSpy).toHaveBeenCalledWith([entry]);
    await service.shutdown();
  });

  it("dispatches each entry to SIEM once and survives a delivery failure", async () => {
    mocks.enqueueSiem.mockRejectedValueOnce(new Error("siem unavailable"));
    const service = makeService();
    const internals = service as unknown as { forwardBatchToSiem: (entries: unknown[]) => void };
    const entry = { _id: "audit-1", action: "update", timestamp: "2026-01-01T00:00:00.000Z" };

    internals.forwardBatchToSiem([entry, entry]);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.enqueueSiem).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });
});

describe("AuditService queryLogs MariaDB pagination", () => {
  it("fetches ids first and then hydrates the page", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: [{ _id: "a2" }, { _id: "a1" }] })
      .mockResolvedValueOnce({ success: true, data: [{ _id: "a1" }, { _id: "a2" }] });
    mocks.adapter.type = "mariadb";
    mocks.adapter.crud = { findMany };
    const service = makeService();

    const result = await service.queryLogs({ offset: 2, limit: 2, tenantId: "tenant-1" });

    expect(result.success).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0][2]).toMatchObject({
      fields: ["_id"],
      offset: 2,
      limit: 2,
    });
    expect(findMany.mock.calls[1][1]).toEqual({ _id: { $in: ["a2", "a1"] } });
    expect(findMany.mock.calls[1][2]).toMatchObject({ tenantId: "tenant-1" });
    await service.shutdown();
  });
});
