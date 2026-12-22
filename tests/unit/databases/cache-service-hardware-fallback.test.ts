/**
 * @file tests/unit/databases/cache-service-hardware-fallback.test.ts
 * @description L1 byte-budget fallback when the hardware profile is unavailable.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@utils/hardware-profile", () => ({
  getHardwareProfile: () => {
    throw new Error("hardware profile unavailable");
  },
}));

import { CacheService } from "@src/databases/cache/cache-service";

describe("CacheService L1 byte-budget fallback", () => {
  it("uses the conservative 64 MB fallback when the hardware profile throws", async () => {
    const service = new CacheService();
    const maxSize = (service as unknown as { l1: { maxSize: number } }).l1.maxSize;

    expect(maxSize).toBe(64 * 1024 * 1024);
    await service.destroy();
  });
});
