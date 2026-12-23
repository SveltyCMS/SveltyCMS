/**
 * @file tests/unit/services/core/settings-service-write.test.ts
 * @description Unit tests for SettingsService write-through cache invalidation.
 *
 * A global write invalidates every tenant snapshot; a tenant-scoped write only
 * invalidates that tenant. Both branches feed the sync-reader fail-safe covered
 * elsewhere, so they must call `invalidateCache` with the right scope.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real settings-service (setup's default mock must not apply here).
vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  return await importOriginal<typeof import("@src/services/core/settings-service")>();
});

import { settingsService } from "@src/services/core/settings-service";

describe("SettingsService write-through invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsService.clearCache();
  });

  it("invalidates every tenant cache on a global private write", async () => {
    const spy = vi.spyOn(settingsService, "invalidateCache");

    await settingsService.setPrivateSetting("SITE_STARTER_ENABLED" as never, true as never);

    expect(spy).toHaveBeenCalledWith();
    spy.mockRestore();
  });

  it("invalidates only the tenant cache on a tenant-scoped private write", async () => {
    const spy = vi.spyOn(settingsService, "invalidateCache");

    await settingsService.setPrivateSetting(
      "SITE_STARTER_ENABLED" as never,
      true as never,
      "tenant-a",
    );

    expect(spy).toHaveBeenCalledWith("tenant-a");
    spy.mockRestore();
  });

  it("invalidates every tenant cache on a global public write", async () => {
    const spy = vi.spyOn(settingsService, "invalidateCache");

    await settingsService.setPublicSetting("SITE_NAME" as never, "New Site" as never);

    expect(spy).toHaveBeenCalledWith();
    spy.mockRestore();
  });

  it("invalidates only the tenant cache on a tenant-scoped public write", async () => {
    const spy = vi.spyOn(settingsService, "invalidateCache");

    await settingsService.setPublicSetting("SITE_NAME" as never, "New Site" as never, "tenant-a");

    expect(spy).toHaveBeenCalledWith("tenant-a");
    spy.mockRestore();
  });
});
