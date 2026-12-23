/**
 * @file tests/unit/routes/testing-reset-stores.test.ts
 * @description Covers `resetSystemStores()` from the testing handler: resets the
 * system state machine and clears rate-limit buckets, logging (never throwing)
 * when the bucket reset fails.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resetSystemState: vi.fn(),
  setSystemState: vi.fn(),
  resetInitializationState: vi.fn(),
  resetRateLimitBuckets: vi.fn(async () => undefined),
}));

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  resetSystemState: mocks.resetSystemState,
  setSystemState: mocks.setSystemState,
}));
vi.mock("@src/hooks/handle-system-state", () => ({
  resetInitializationState: mocks.resetInitializationState,
}));
vi.mock("@src/hooks/handle-rate-limit", () => ({
  resetRateLimitBuckets: mocks.resetRateLimitBuckets,
}));

import { resetSystemStores } from "@src/routes/api/[...path]/handlers/testing/testing-shared";

describe("resetSystemStores", () => {
  beforeEach(() => {
    mocks.resetSystemState.mockClear();
    mocks.setSystemState.mockClear();
    mocks.resetInitializationState.mockClear();
    mocks.resetRateLimitBuckets.mockReset();
    mocks.resetRateLimitBuckets.mockResolvedValue(undefined);
  });

  it("resets the system state and clears rate-limit buckets", async () => {
    await resetSystemStores();

    expect(mocks.resetSystemState).toHaveBeenCalledTimes(1);
    expect(mocks.setSystemState).toHaveBeenCalledWith("READY", "Test reset completed");
    expect(mocks.resetInitializationState).toHaveBeenCalledTimes(1);
    expect(mocks.resetRateLimitBuckets).toHaveBeenCalledTimes(1);
  });

  it("logs rate-limit bucket reset failures without throwing", async () => {
    mocks.resetRateLimitBuckets.mockRejectedValueOnce(new Error("redis down"));

    await expect(resetSystemStores()).resolves.toBeUndefined();
    expect(mocks.resetRateLimitBuckets).toHaveBeenCalledTimes(1);
  });
});
