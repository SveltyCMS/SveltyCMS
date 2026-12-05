/**
 * @file tests/unit/server/preflight.test.ts
 * @description Unit tests for production boot preflight checks.
 */

import { describe, it, expect } from "vitest";
import { checkProductionPreflight } from "@src/server/preflight";

const VALID_32 = "a".repeat(32);
const VALID_32_ALT = "b".repeat(32);
const VALID_32_ENC = "c".repeat(32);

describe("checkProductionPreflight", () => {
  it("skips checks outside production", () => {
    const res = checkProductionPreflight({ NODE_ENV: "development" });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("fails when required secrets are missing or too short in production", () => {
    const res = checkProductionPreflight({
      NODE_ENV: "production",
      JWT_SECRET_KEY: "short",
    });
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(3);
  });

  it("fails when RATE_LIMIT_SECRET equals JWT_SECRET_KEY", () => {
    const res = checkProductionPreflight({
      NODE_ENV: "production",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32,
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("distinct"))).toBe(true);
  });

  it("requires ORIGIN for node adapter and explicit opt-in for unbounded sessions", () => {
    const res = checkProductionPreflight({
      NODE_ENV: "production",
      ADAPTER: "node",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32_ALT,
      SESSION_MAX_PER_USER: "0",
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("ORIGIN"))).toBe(true);
    expect(res.errors.some((e) => e.includes("ALLOW_UNBOUNDED_SESSIONS"))).toBe(true);
  });

  it("rejects a blank or short SETUP_TOKEN when one is configured", () => {
    const base = {
      NODE_ENV: "production",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32_ALT,
    };
    expect(checkProductionPreflight({ ...base, SETUP_TOKEN: "short" }).ok).toBe(false);
    expect(
      checkProductionPreflight({ ...base, SETUP_TOKEN: "   " }).errors.some((e) =>
        e.includes("SETUP_TOKEN"),
      ),
    ).toBe(true);
    expect(checkProductionPreflight({ ...base, SETUP_TOKEN: "a".repeat(32) }).ok).toBe(true);
  });

  it("passes when all production invariants are satisfied", () => {
    const res = checkProductionPreflight({
      NODE_ENV: "production",
      ADAPTER: "node",
      ORIGIN: "https://cms.example.com",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32_ALT,
      SESSION_MAX_PER_USER: "5",
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("allows pre-setup and config-file production boots unless env secrets are weak", () => {
    expect(checkProductionPreflight({ NODE_ENV: "production" }, { setupComplete: false }).ok).toBe(
      true,
    );
    expect(
      checkProductionPreflight({ NODE_ENV: "production" }, { allowConfigFileSecrets: true }).ok,
    ).toBe(true);
    expect(
      checkProductionPreflight(
        { NODE_ENV: "production", JWT_SECRET_KEY: "weak" },
        { allowConfigFileSecrets: true },
      ).ok,
    ).toBe(false);
    expect(checkProductionPreflight({ NODE_ENV: "production", TEST_MODE: "true" }).ok).toBe(false);
  });

  it("rejects a production test flag without a test secret or explicit override", () => {
    const base = {
      NODE_ENV: "production",
      ADAPTER: "node",
      ORIGIN: "https://cms.example.com",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32_ALT,
      SESSION_MAX_PER_USER: "5",
    };

    for (const flag of ["TEST_MODE", "PLAYWRIGHT_TEST", "VITE_TEST_MODE"] as const) {
      const res = checkProductionPreflight({ ...base, [flag]: "true" });
      expect(res.ok).toBe(false);
      expect(
        res.errors.some((e) => e.includes("TEST_MODE/PLAYWRIGHT_TEST must not be enabled")),
      ).toBe(true);
    }
  });

  it("allows a production test flag with TEST_API_SECRET or ALLOW_TEST_MODE_IN_PROD", () => {
    const base = {
      NODE_ENV: "production",
      ADAPTER: "node",
      ORIGIN: "https://cms.example.com",
      JWT_SECRET_KEY: VALID_32,
      ENCRYPTION_KEY: VALID_32_ENC,
      RATE_LIMIT_SECRET: VALID_32_ALT,
      SESSION_MAX_PER_USER: "5",
    };

    expect(
      checkProductionPreflight({ ...base, TEST_MODE: "true", TEST_API_SECRET: "s3cret" }).ok,
    ).toBe(true);
    expect(
      checkProductionPreflight({ ...base, PLAYWRIGHT_TEST: "true", TEST_API_SECRET: "s3cret" }).ok,
    ).toBe(true);
    expect(
      checkProductionPreflight({ ...base, TEST_MODE: "true", ALLOW_TEST_MODE_IN_PROD: "true" }).ok,
    ).toBe(true);
  });

  it("warns loudly but keeps the benchmark harness early return", () => {
    const res = checkProductionPreflight({
      NODE_ENV: "production",
      BENCHMARK: "true",
      TEST_MODE: "true",
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings?.some((warning) => warning.includes("BENCHMARK"))).toBe(true);

    const raw = checkProductionPreflight({
      NODE_ENV: "production",
      BENCH_VERIFY_RAW: "1",
    });
    expect(raw.warnings?.some((warning) => warning.includes("BENCHMARK"))).toBe(true);
  });

  it("does not warn about benchmark flags outside production", () => {
    expect(
      checkProductionPreflight({ NODE_ENV: "development", BENCHMARK: "true" }).warnings,
    ).toBeUndefined();
  });
});
