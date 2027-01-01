/**
 * @file tests/unit/stores/setup-store-error-surfacing.test.ts
 * @description Setup store failures must be visible, never silent.
 *
 * Covers seeding failures (remote-reported and thrown), seeding before a
 * connection test, thrown database tests, failed re-tests after a config
 * change, and the invalid-state branch of completeSetup.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  completeSetup: vi.fn(),
  probeRedis: vi.fn(async () => ({ success: false })),
  seedDatabase: vi.fn(),
  testDatabaseConnection: vi.fn(),
  testRedisConnection: vi.fn(),
}));

vi.mock("@src/routes/setup/setup.remote", () => ({
  completeSetup: h.completeSetup,
  probeRedis: h.probeRedis,
  seedDatabase: h.seedDatabase,
  testDatabaseConnection: h.testDatabaseConnection,
  testRedisConnection: h.testRedisConnection,
}));

import { setupStore } from "@src/stores/setup-store.svelte";

describe("Setup Store error surfacing", () => {
  beforeEach(() => {
    setupStore.clear();
    vi.clearAllMocks();
  });

  it("surfaces the remote error when seedDatabase returns success false", async () => {
    const { wizard } = setupStore;
    wizard.dbTestPassed = true;
    h.seedDatabase.mockResolvedValueOnce({
      success: false,
      error: "disk full",
      code: "SEED_FAILED",
    });

    const result = await setupStore.seedDatabase();

    expect(result).toBe(false);
    expect(wizard.errorMessage).toBe("disk full");
  });

  it("surfaces an error when the seedDatabase remote rejects", async () => {
    const { wizard } = setupStore;
    wizard.dbTestPassed = true;
    h.seedDatabase.mockRejectedValueOnce(new Error("network down"));

    const result = await setupStore.seedDatabase();

    expect(result).toBe(false);
    expect(wizard.errorMessage).toBeTruthy();
  });

  it("refuses to seed before the connection test and explains why", async () => {
    const { wizard } = setupStore;
    wizard.dbTestPassed = false;

    const result = await setupStore.seedDatabase();

    expect(result).toBe(false);
    expect(wizard.errorMessage).toContain("connection has not been tested");
    expect(h.seedDatabase).not.toHaveBeenCalled();
  });

  it("reports validation errors and jumps to the first invalid step on completeSetup", async () => {
    const { wizard } = setupStore;
    // Default admin user is empty/invalid, so step 1 is the first invalid step.
    wizard.currentStep = 5;

    const result = await setupStore.completeSetup();

    expect(result).toBe(false);
    expect(wizard.errorMessage).toBe("Please fix validation errors before completing setup.");
    expect(wizard.currentStep).toBe(1);
    expect(h.completeSetup).not.toHaveBeenCalled();
  });

  it("surfaces a thrown database test error in the result banner", async () => {
    const { wizard } = setupStore;
    // A previous successful test left a fingerprint for this config: the
    // banner must still show when the next attempt throws.
    wizard.dbTestPassed = true;
    wizard.lastTestFingerprint = JSON.stringify(wizard.dbConfig);
    h.testDatabaseConnection.mockRejectedValueOnce(
      Object.assign(new Error("Setup already complete"), { status: 403 }),
    );

    const result = await setupStore.testDatabaseConnection();

    expect(result).toBe(false);
    expect(wizard.isLoading).toBe(false);
    expect(wizard.dbTestPassed).toBe(false);
    expect(wizard.lastDbTestResult?.success).toBe(false);
    expect(wizard.lastDbTestResult?.error).toContain("Setup already complete");
    expect(wizard.errorMessage).toContain("Setup already complete");
    expect(wizard.showDbDetails).toBe(true);
    // Stale success state must not hide the error banner.
    expect(setupStore.dbConfigChangedSinceTest).toBe(false);
  });

  it("shows a failed re-test after a config change (no stale success fingerprint)", async () => {
    const { wizard } = setupStore;
    wizard.dbTestPassed = true;
    wizard.lastTestFingerprint = JSON.stringify({ ...wizard.dbConfig, name: "other.db" });
    wizard.dbConfig = { ...wizard.dbConfig, name: "changed.db" };
    h.testDatabaseConnection.mockResolvedValueOnce({
      success: false,
      error: "Unknown database 'changed'",
    });

    const result = await setupStore.testDatabaseConnection();

    expect(result).toBe(false);
    expect(wizard.errorMessage).toBe("Unknown database 'changed'");
    expect(wizard.lastDbTestResult?.error).toBe("Unknown database 'changed'");
    expect(setupStore.dbConfigChangedSinceTest).toBe(false);
  });
});
