/**
 * @file tests/unit/security/totp-hmac-secret-warm.test.ts
 * @description Backup-code HMAC secret resolution warms the async settings cache
 * when the sync cache is cold (fresh process / post-reset) and fails closed when
 * JWT_SECRET_KEY is truly unavailable.
 *
 * Features:
 * - Cold sync settings cache triggers one loadSettingsCache() and succeeds
 * - Warm secret is memoized (no second settings load)
 * - Fails closed with a clear error when the secret stays missing
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state: {
    secret: string | undefined;
    loadImpl: () => Promise<void>;
    loads: number;
  } = {
    secret: undefined,
    loadImpl: async () => {},
    loads: 0,
  };
  return state;
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: (key: string) => (key === "JWT_SECRET_KEY" ? h.secret : undefined),
  loadSettingsCache: async () => {
    h.loads += 1;
    await h.loadImpl();
    return {};
  },
}));

describe("TOTP backup-code HMAC secret resolution", () => {
  beforeEach(() => {
    h.secret = undefined;
    h.loads = 0;
    h.loadImpl = async () => {};
    vi.resetModules();
  });

  it("warms the async settings cache when the sync cache is cold, then memoizes", async () => {
    h.loadImpl = async () => {
      // The secret lands only after a real async tick — a caller that drops
      // `await settings.loadSettingsCache()` must observe the cold cache.
      await Promise.resolve();
      h.secret = "warmed-jwt-secret-0123456789abcdef0123456789";
    };
    const totp = await import("@src/databases/auth/totp");

    const first = await totp.hashBackupCode("ABC123");
    const second = await totp.hashBackupCode("ABC123");

    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(h.loads).toBe(1);
  });

  it("fails closed when JWT_SECRET_KEY is still unavailable after warming", async () => {
    const totp = await import("@src/databases/auth/totp");

    await expect(totp.hashBackupCode("ABC123")).rejects.toThrow(/HMAC secret unavailable/);
    expect(h.loads).toBe(1);
  });
});
