/**
 * @file tests/unit/databases/adaptive-update-coalescing.test.ts
 * @description Whitebox tests for the adaptive UPDATE lane on NetworkDbQueueGate.
 *
 * Contract:
 * - `SVELTY_WRITE_COALESCE_UPDATE=1` makes an UPDATE on an idle gate execute
 *   without the coalescer's scheduler hop (sub-millisecond zero-load path).
 * - Once another mutation is in flight, later updates are coalesced.
 * - Inserts/deletes keep their pre-existing scheduling: direct when only the
 *   UPDATE flag is set, coalesced under `SVELTY_WRITE_COALESCING=1`.
 * - With the UPDATE flag off, scheduling is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

async function freshGate() {
  // The env is read in the constructor; import per test so module state is clean.
  const { NetworkDbQueueGate } = await import("@src/databases/core/network-db-queue-gate");
  return new NetworkDbQueueGate({
    maxConcurrency: 4,
    maxQueue: 16,
    name: "AdaptiveTest",
    enableWriteCoalescing: true,
  });
}

describe("NetworkDbQueueGate — adaptive UPDATE coalescing", () => {
  beforeEach(() => {
    delete process.env.SVELTY_WRITE_COALESCING;
    delete process.env.SVELTY_WRITE_COALESCE_UPDATE;
  });

  afterEach(() => {
    for (const key of ["SVELTY_WRITE_COALESCING", "SVELTY_WRITE_COALESCE_UPDATE"]) {
      const original = ORIGINAL_ENV[key];
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
    vi.restoreAllMocks();
  });

  it("runs an idle update immediately and coalesces once an update is in flight", async () => {
    process.env.SVELTY_WRITE_COALESCE_UPDATE = "1";
    const gate = await freshGate();

    const order: number[] = [];
    let firstStarted = false;
    const first = gate.coalesceWrite(async () => {
      firstStarted = true;
      order.push(1);
      return 1;
    }, "update");

    // `acquire` starts the operation synchronously; a coalesced submission would
    // still be waiting for setImmediate here.
    expect(firstStarted).toBe(true);
    expect(gate.getMetrics().adaptiveUpdates).toMatchObject({
      enabled: true,
      immediate: 1,
      coalesced: 0,
    });

    const second = gate.coalesceWrite(async () => {
      order.push(2);
      return 2;
    }, "update");

    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual([1, 2]);
    expect(gate.getMetrics().adaptiveUpdates).toMatchObject({
      enabled: true,
      immediate: 1,
      coalesced: 1,
    });
  });

  it("routes inserts by env flag: direct under UPDATE-only, coalesced under SVELTY_WRITE_COALESCING=1", async () => {
    const cases: Array<{
      env: Record<string, string>;
      runsImmediately: boolean;
      adaptive?: Record<string, unknown>;
    }> = [
      {
        env: { SVELTY_WRITE_COALESCE_UPDATE: "1" },
        runsImmediately: true,
        adaptive: { enabled: true, immediate: 0, coalesced: 0 },
      },
      {
        env: { SVELTY_WRITE_COALESCING: "1" },
        runsImmediately: false,
      },
    ];

    for (const testCase of cases) {
      delete process.env.SVELTY_WRITE_COALESCING;
      delete process.env.SVELTY_WRITE_COALESCE_UPDATE;
      for (const [key, value] of Object.entries(testCase.env)) process.env[key] = value;

      const gate = await freshGate();
      let ran = false;
      const pending = gate.coalesceWrite(async () => {
        ran = true;
        return "inserted";
      }, "insert");

      expect(ran, JSON.stringify(testCase.env)).toBe(testCase.runsImmediately);
      await expect(pending).resolves.toBe("inserted");
      if (testCase.adaptive) {
        expect(gate.getMetrics().adaptiveUpdates).toMatchObject(testCase.adaptive);
      }
    }
  });

  it("keeps the deferred path and disables adaptive updates when only SVELTY_WRITE_COALESCING=1 is set", async () => {
    process.env.SVELTY_WRITE_COALESCING = "1";
    const gate = await freshGate();

    let ran = false;
    const pending = gate.coalesceWrite(async () => {
      ran = true;
      return "updated";
    }, "update");

    expect(ran).toBe(false);
    await expect(pending).resolves.toBe("updated");
    expect(gate.getMetrics().adaptiveUpdates).toMatchObject({
      enabled: false,
      immediate: 0,
      coalesced: 1,
    });
  });

  it("does not create a coalescer without an opt-in env flag", async () => {
    const gate = await freshGate();
    expect(gate.getCoalescerMetrics()).toBeNull();
    expect(gate.getMetrics().adaptiveUpdates?.enabled).toBe(false);
  });
});
