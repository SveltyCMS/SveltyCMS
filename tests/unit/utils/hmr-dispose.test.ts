/**
 * @file tests/unit/utils/hmr-dispose.test.ts
 * @description HMR timer disposal helper: clears the owned timer and its global
 * slot, leaves a slot owned by a newer timer untouched, and no-ops outside HMR.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { bindHotTimerDispose } from "@src/utils/hmr-dispose";

describe("bindHotTimerDispose", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is a no-op when import.meta.hot is unavailable", () => {
    vi.useFakeTimers();
    const timer = setInterval(() => {}, 1000);
    const scope: Record<string, unknown> = { slot: timer };

    expect(() => bindHotTimerDispose(undefined, timer, scope, "slot")).not.toThrow();
    expect(scope.slot).toBe(timer);
    clearInterval(timer);
  });

  it("clears the timer and deletes its global slot on dispose", () => {
    vi.useFakeTimers();
    const timer = setInterval(() => {}, 1000);
    const scope: Record<string, unknown> = { slot: timer };
    let disposeCallback: (() => void) | undefined;
    const hot = {
      dispose: vi.fn((callback: () => void) => {
        disposeCallback = callback;
      }),
    };

    bindHotTimerDispose(hot, timer, scope, "slot");

    expect(hot.dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    disposeCallback?.();
    expect(scope).not.toHaveProperty("slot");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a global slot that a newer timer already owns", () => {
    vi.useFakeTimers();
    const staleTimer = setInterval(() => {}, 1000);
    const freshTimer = setInterval(() => {}, 1000);
    const scope: Record<string, unknown> = { slot: freshTimer };
    let disposeCallback: (() => void) | undefined;

    bindHotTimerDispose(
      {
        dispose: (callback: () => void) => {
          disposeCallback = callback;
        },
      },
      staleTimer,
      scope,
      "slot",
    );
    disposeCallback?.();

    expect(scope.slot).toBe(freshTimer);
    // Only the stale timer was cleared; the newer one keeps running.
    expect(vi.getTimerCount()).toBe(1);
    clearInterval(freshTimer);
  });
});
