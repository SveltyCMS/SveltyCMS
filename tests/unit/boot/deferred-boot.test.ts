/**
 * @file tests/unit/boot/deferred-boot.test.ts
 * @description Tests for scheduleBackgroundBoot idempotency per label.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { scheduleBackgroundBoot } from "@src/services/boot/deferred-boot";

describe("scheduleBackgroundBoot", () => {
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>).__SVELTY_BACKGROUND_BOOT_SCHEDULED__;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).__SVELTY_BACKGROUND_BOOT_SCHEDULED__;
  });

  it("runs distinct labels (e.g. Prewarm and Background) independently", () => {
    const prewarm = vi.fn();
    const background = vi.fn();

    scheduleBackgroundBoot(prewarm, "Prewarm");
    scheduleBackgroundBoot(background, "Background");

    vi.runAllTimers();

    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(background).toHaveBeenCalledTimes(1);
  });

  it("ignores duplicate calls with the same label", () => {
    const first = vi.fn();
    const second = vi.fn();

    scheduleBackgroundBoot(first, "Background");
    scheduleBackgroundBoot(second, "Background");

    vi.runAllTimers();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
});
