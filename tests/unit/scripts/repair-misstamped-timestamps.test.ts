/**
 * @file tests/unit/scripts/repair-misstamped-timestamps.test.ts
 * @description Unit tests for the API-12 repair script's pure shift helper and
 * its dry-run vs apply decision (no database required).
 *
 * Features:
 * - shiftIsoByMinutes: positive/negative offset shift and invalid-timestamp rejection
 * - planTimestampRepair: scans, skips missing/invalid rows, zero-offset no-op
 * - repairMisstampedTimestamps: dry-run, crud.update apply, surgical hook preference
 */

import { describe, it, expect, vi } from "vitest";
import {
  planTimestampRepair,
  repairMisstampedTimestamps,
  shiftIsoByMinutes,
  type TimestampRepairAdapter,
} from "../../../scripts/maintenance/repair-misstamped-timestamps";

describe("API-12 repair: shiftIsoByMinutes", () => {
  it("subtracts a positive UTC offset to recover the true instant", () => {
    // DB session at UTC+5 stored 15:00 wall-clock (true 10:00Z).
    expect(shiftIsoByMinutes("2026-01-01T15:00:00.000Z", -300)).toBe("2026-01-01T10:00:00.000Z");
    // DB session at UTC-3 stored 07:00 wall-clock (true 10:00Z).
    expect(shiftIsoByMinutes("2026-01-01T07:00:00.000Z", 180)).toBe("2026-01-01T10:00:00.000Z");
  });

  it("rejects an unparseable timestamp instead of guessing", () => {
    expect(() => shiftIsoByMinutes("not-a-date", 0)).toThrow(/Invalid ISO timestamp/);
  });
});

describe("API-12 repair: planTimestampRepair", () => {
  it("plans shifts and skips missing/invalid values", () => {
    const plan = planTimestampRepair(
      [
        { _id: "a", createdAt: "2026-01-01T15:00:00.000Z" },
        { _id: "b", createdAt: "not-a-date" },
        { _id: "c" },
      ],
      "createdAt",
      300,
    );

    expect(plan.scanned).toBe(3);
    expect(plan.skipped).toBe(2);
    expect(plan.changes).toEqual([
      {
        id: "a",
        before: "2026-01-01T15:00:00.000Z",
        after: "2026-01-01T10:00:00.000Z",
      },
    ]);
  });

  it("produces no changes for a zero offset", () => {
    const plan = planTimestampRepair(
      [{ _id: "a", createdAt: "2026-01-01T15:00:00.000Z" }],
      "createdAt",
      0,
    );
    expect(plan.changes).toHaveLength(0);
  });
});

describe("API-12 repair: repairMisstampedTimestamps", () => {
  const rows = [{ _id: "a", createdAt: "2026-01-01T15:00:00.000Z" }];

  function makeAdapter(extra: Partial<TimestampRepairAdapter> = {}): {
    adapter: TimestampRepairAdapter;
    update: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  } {
    const update = vi.fn(async () => ({ success: true }));
    const findMany = vi.fn(async () => ({ success: true, data: rows }));
    const adapter: TimestampRepairAdapter = {
      crud: { findMany, update },
      ...extra,
    };
    return { adapter, update, findMany };
  }

  it("dry-run reports what would change and writes nothing", async () => {
    const { adapter, update, findMany } = makeAdapter();

    const report = await repairMisstampedTimestamps(adapter, {
      collection: "content_revisions",
      field: "createdAt",
      offsetMinutes: 300,
    });

    expect(report.dryRun).toBe(true);
    expect(report.wouldChange).toBe(1);
    expect(report.applied).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it("apply shifts matching timestamps through crud.update when no hook exists", async () => {
    const { adapter, update } = makeAdapter();

    const report = await repairMisstampedTimestamps(adapter, {
      collection: "content_revisions",
      field: "createdAt",
      offsetMinutes: 300,
      apply: true,
    });

    expect(report.dryRun).toBe(false);
    expect(report.applied).toBe(1);
    expect(update).toHaveBeenCalledWith(
      "content_revisions",
      "a",
      { createdAt: "2026-01-01T10:00:00.000Z" },
      undefined,
    );
  });

  it("prefers the adapter's surgical repair hook when available", async () => {
    const repairStoredTimestamp = vi.fn(async () => ({ success: true, data: { affected: 1 } }));
    const { adapter, update } = makeAdapter({ repairStoredTimestamp });

    const report = await repairMisstampedTimestamps(adapter, {
      collection: "content_revisions",
      field: "createdAt",
      offsetMinutes: 300,
      apply: true,
    });

    expect(report.applied).toBe(1);
    expect(repairStoredTimestamp).toHaveBeenCalledWith(
      "content_revisions",
      "a",
      "createdAt",
      "2026-01-01T10:00:00.000Z",
      undefined,
    );
    expect(update).not.toHaveBeenCalled();
  });
});
