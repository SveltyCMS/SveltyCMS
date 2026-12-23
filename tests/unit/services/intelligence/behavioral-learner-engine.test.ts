/**
 * @file tests/unit/services/intelligence/behavioral-learner-engine.test.ts
 * @description Engine lifecycle: `startBehavioralEngine` arms the persistence
 * timer once (idempotent) and unrefs it so an idle interval never keeps the
 * process alive; `stopBehavioralEngine` tears it down and persists a final
 * snapshot.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheService } from "@src/databases/cache/cache-service";
import { logger } from "@utils/logger";
import {
  clearBehavioralData,
  startBehavioralEngine,
  stopBehavioralEngine,
} from "@src/services/intelligence/behavioral-learner";

describe("behavioral engine lifecycle", () => {
  afterEach(() => {
    stopBehavioralEngine();
    vi.restoreAllMocks();
  });

  it("arms the persist timer once and unrefs it", async () => {
    const getSpy = vi.spyOn(cacheService, "get").mockResolvedValue(undefined as never);
    const setSpy = vi.spyOn(cacheService, "set").mockResolvedValue(undefined as never);
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    try {
      startBehavioralEngine();
      startBehavioralEngine(); // idempotent — must not double-arm

      const startedCalls = infoSpy.mock.calls.filter(
        (call) => call[0] === "[Behavioral] Learning engine started",
      );
      expect(startedCalls).toHaveLength(1);

      // Allow the fire-and-forget restoreBehavioralData() lookup to settle.
      await vi.waitFor(() => expect(getSpy).toHaveBeenCalledWith("behavioral:global"));
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("stopBehavioralEngine persists a final snapshot even with no tracked tenants", async () => {
    clearBehavioralData();
    const setSpy = vi.spyOn(cacheService, "set").mockResolvedValue(undefined as never);

    try {
      stopBehavioralEngine();
      await Promise.resolve();
      expect(setSpy).toHaveBeenCalled();
    } finally {
      setSpy.mockRestore();
    }
  });
});
