/**
 * @file tests/unit/security/argon2-profile-selector.test.ts
 * @description Locks the Argon2id profile selector to production parameters.
 *
 * `src/utils/security/crypto.ts` picks the 1 MB test profile only when one of
 * the harness runtimes is present (NODE_ENV=test, VITEST=true, BUN_TEST=true)
 * and NODE_ENV is not production. NODE_ENV=production always yields the 64 MB
 * profile, whatever other flags are present.
 */

import { describe, expect, it, vi } from "vitest";

const ENV_KEYS = [
  "NODE_ENV",
  "VITEST",
  "BUN_TEST",
  "TEST_MODE",
  "VITE_TEST_MODE",
  "PLAYWRIGHT_TEST",
  "BENCHMARK",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const PROD_PROFILE = { memoryCost: 65_536, timeCost: 3, parallelism: 4, type: 2 };
const TEST_PROFILE = { memoryCost: 1024, timeCost: 1, parallelism: 1, type: 2 };

/**
 * Import `@utils/security/crypto` with exactly the given environment: every
 * key in ENV_KEYS is cleared first so the harness defaults (VITEST=true,
 * NODE_ENV=test from tests/unit/setup.ts) cannot leak into the scenario.
 */
async function loadCryptoWithEnv(env: Partial<Record<EnvKey, string>>) {
  const saved = new Map<EnvKey, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) process.env[key as EnvKey] = value;
    }
    vi.resetModules();
    return await import("@utils/security/crypto");
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("Argon2id profile selector", () => {
  it("uses the 64 MB profile in production", async () => {
    const { ARGON2_CONFIG } = await loadCryptoWithEnv({ NODE_ENV: "production" });
    expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
  });

  it("ignores TEST_MODE, PLAYWRIGHT_TEST, VITE_TEST_MODE and BENCHMARK in production", async () => {
    const scenarios: Partial<Record<EnvKey, string>>[] = [
      { NODE_ENV: "production", TEST_MODE: "true" },
      { NODE_ENV: "production", PLAYWRIGHT_TEST: "true" },
      { NODE_ENV: "production", TEST_MODE: "true", PLAYWRIGHT_TEST: "true" },
      {
        NODE_ENV: "production",
        TEST_MODE: "true",
        PLAYWRIGHT_TEST: "true",
        VITE_TEST_MODE: "true",
        BENCHMARK: "true",
      },
    ];

    for (const env of scenarios) {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
      expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(PROD_PROFILE);
    }
  });

  it("keeps the 64 MB profile in production even with harness flags set", async () => {
    const scenarios: Partial<Record<EnvKey, string>>[] = [
      { NODE_ENV: "production", VITEST: "true" },
      { NODE_ENV: "production", BUN_TEST: "true" },
      { NODE_ENV: "production", VITEST: "true", BUN_TEST: "true" },
      {
        NODE_ENV: "production",
        VITEST: "true",
        BUN_TEST: "true",
        TEST_MODE: "true",
        PLAYWRIGHT_TEST: "true",
      },
    ];

    for (const env of scenarios) {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
      expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(PROD_PROFILE);
    }
  });

  it("uses the 64 MB profile when NODE_ENV is missing", async () => {
    const { ARGON2_CONFIG } = await loadCryptoWithEnv({ TEST_MODE: "true" });
    expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
  });

  it("keeps production parameters for a development/preview server", async () => {
    const { ARGON2_CONFIG } = await loadCryptoWithEnv({
      NODE_ENV: "development",
      TEST_MODE: "true",
    });
    expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
  });

  it("selects the 1 MB profile only for explicit non-production test runtimes", async () => {
    const scenarios: Partial<Record<EnvKey, string>>[] = [
      { NODE_ENV: "test" },
      { NODE_ENV: "test", VITEST: "true" },
      { VITEST: "true" },
      { BUN_TEST: "true" },
    ];

    for (const env of scenarios) {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
      expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(TEST_PROFILE);
    }
  });

  it("hashPassword encodes the production parameters in production", async () => {
    const { hashPassword } = await loadCryptoWithEnv({
      NODE_ENV: "production",
      TEST_MODE: "true",
    });
    const hash = await hashPassword("argon2-profile-test");
    const [algorithm, version, params] = hash.split("$").slice(1, 4);
    expect(algorithm).toBe("argon2id");
    expect(version).toBe("v=19");
    expect(params.split(",").sort()).toEqual(["m=65536", "p=4", "t=3"]);
  });
});
