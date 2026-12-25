/**
 * @file tests/unit/databases/config-state.test.ts
 * @description Unit tests for database config-state helpers: env-only SQLite DB_HOST
 * defaults and TRUSTED_PROXIES cache invalidation.
 *
 * Features:
 * - env-only sqlite DB_HOST default ("127.0.0.1") and explicit passthrough
 * - file-based and non-sqlite fail-closed behavior
 * - full env-only override assembly
 * - TRUSTED_PROXIES cache identity and config-stamp invalidation
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getEnvOverrides,
  clearPrivateConfigCache,
  getConfigStamp,
  getTrustedProxies,
  setPrivateEnv,
  type AppPrivateConfig,
} from "@src/databases/config-state";

describe("config-state-env-only", () => {
  /** Env keys this suite mutates. Snapshot/restore keeps test isolation. */
  const MUTATED_ENV_KEYS = [
    "DB_TYPE",
    "DB_HOST",
    "DB_PORT",
    "DB_USER",
    "DB_PASSWORD",
    "DB_NAME",
    "JWT_SECRET_KEY",
    "ENCRYPTION_KEY",
    "TEST_API_SECRET",
  ] as const;

  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = Object.fromEntries(MUTATED_ENV_KEYS.map((key) => [key, process.env[key]]));
  });

  afterEach(() => {
    for (const key of MUTATED_ENV_KEYS) {
      const original = envSnapshot[key];
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
  });

  describe("getEnvOverrides env-only sqlite DB_HOST default", () => {
    it("injects 127.0.0.1 for sqlite env-only when DB_HOST is absent", () => {
      process.env.DB_TYPE = "sqlite";

      const overrides = getEnvOverrides(true);

      expect(overrides.DB_HOST).toBe("127.0.0.1");
      // Sqlite must not pick up relational/network credential fields.
      expect(overrides.DB_PORT).toBeUndefined();
      expect(overrides.DB_USER).toBeUndefined();
      expect(overrides.DB_PASSWORD).toBeUndefined();
    });

    it("respects an explicit DB_HOST for sqlite env-only (not overwritten)", () => {
      process.env.DB_TYPE = "sqlite";
      process.env.DB_HOST = "192.168.50.10";

      const overrides = getEnvOverrides(true);

      expect(overrides.DB_HOST).toBe("192.168.50.10");
    });

    it("does not inject DB_HOST in file-based mode (envOnly=false) for sqlite", () => {
      process.env.DB_TYPE = "sqlite";

      const overrides = getEnvOverrides(false);

      // A real config/private.ts missing DB_HOST must still fail validation.
      expect(overrides.DB_HOST).toBeUndefined();
    });

    it("does not inject DB_HOST for non-sqlite env-only (fail-closed)", () => {
      process.env.DB_TYPE = "postgresql";

      const overrides = getEnvOverrides(true);

      expect(overrides.DB_HOST).toBeUndefined();
    });

    it("copies DB_HOST for non-sqlite env-only when explicitly present", () => {
      process.env.DB_TYPE = "mariadb";
      process.env.DB_HOST = "db.internal.example";

      const overrides = getEnvOverrides(true);

      expect(overrides.DB_HOST).toBe("db.internal.example");
    });

    it("assembles a full env-only sqlite override set with the DB_HOST default", () => {
      const jwtSecret = "j".repeat(64); // Schema requires ≥32 chars for realism.
      const encryptionKey = "e".repeat(64);
      process.env.DB_TYPE = "sqlite";
      process.env.DB_NAME = "benchmark-db";
      process.env.JWT_SECRET_KEY = jwtSecret;
      process.env.ENCRYPTION_KEY = encryptionKey;
      process.env.TEST_API_SECRET = "test-secret-abc";

      const overrides = getEnvOverrides(true);

      expect(overrides.DB_HOST).toBe("127.0.0.1");
      expect(overrides.DB_NAME).toBe("benchmark-db");
      expect(overrides.JWT_SECRET_KEY).toBe(jwtSecret);
      expect(overrides.ENCRYPTION_KEY).toBe(encryptionKey);
      expect(overrides.TEST_API_SECRET).toBe("test-secret-abc");
    });
  });
});

describe("config-state-trusted-proxies", () => {
  afterEach(() => {
    // Restore a clean module state for the next test file (config-state is
    // isolated per test file, but keep the singleton tidy within this file).
    clearPrivateConfigCache(false);
  });

  describe("getTrustedProxies cache invalidation", () => {
    it("returns the cached array identity for the same config stamp", () => {
      setPrivateEnv({ TRUSTED_PROXIES: "10.0.0.1,10.0.0.2" } as unknown as AppPrivateConfig);

      const first = getTrustedProxies();
      const second = getTrustedProxies();

      expect(first).toBe(second);
      expect(first).toEqual(["10.0.0.1", "10.0.0.2"]);
    });

    it("returns new proxies after a config stamp change", () => {
      setPrivateEnv({ TRUSTED_PROXIES: "10.0.0.1,10.0.0.2" } as unknown as AppPrivateConfig);
      const before = getTrustedProxies();
      const stampBefore = getConfigStamp();

      setPrivateEnv({ TRUSTED_PROXIES: "192.168.1.1" } as unknown as AppPrivateConfig);

      expect(getConfigStamp()).toBeGreaterThan(stampBefore);
      const after = getTrustedProxies();
      expect(after).toEqual(["192.168.1.1"]);
      expect(after).not.toBe(before);
    });

    it("supports the 'all' sentinel and clears it on a new stamp", () => {
      setPrivateEnv({ TRUSTED_PROXIES: "all" } as unknown as AppPrivateConfig);
      expect(getTrustedProxies()).toBe("all");

      setPrivateEnv({ TRUSTED_PROXIES: "10.1.1.1" } as unknown as AppPrivateConfig);
      expect(getTrustedProxies()).toEqual(["10.1.1.1"]);
    });
  });
});
