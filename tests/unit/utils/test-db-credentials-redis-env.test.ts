/**
 * @file tests/unit/utils/test-db-credentials-redis-env.test.ts
 * @description Unit tests for the Redis coordinate derivation in `getBenchmarkTestEnv`.
 *
 * Features:
 * - explicit override precedence (host/port/password)
 * - loopback defaults and omission of REDIS_PASSWORD when unset
 * - process.env fallback for Redis connection coordinates
 * - non-Redis benchmark runs never emit Redis keys
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBenchmarkTestEnv } from "@src/utils/test-db-credentials";

const REDIS_ENV_KEYS = ["USE_REDIS", "REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD"] as const;

describe("getBenchmarkTestEnv — Redis coordinates", () => {
  const original: Partial<Record<(typeof REDIS_ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const key of REDIS_ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of REDIS_ENV_KEYS) {
      const value = original[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("uses explicit host, port, and password overrides when USE_REDIS=true", () => {
    const env = getBenchmarkTestEnv("sqlite", {
      USE_REDIS: "true",
      REDIS_HOST: "redis.internal",
      REDIS_PORT: "6380",
      REDIS_PASSWORD: "override-secret",
    });

    expect(env.USE_REDIS).toBe("true");
    expect(env.BENCHMARK_NO_REDIS).toBe("0");
    expect(env.REDIS_HOST).toBe("redis.internal");
    expect(env.REDIS_PORT).toBe("6380");
    expect(env.REDIS_PASSWORD).toBe("override-secret");
  });

  it("defaults to 127.0.0.1:6379 and omits REDIS_PASSWORD when unset", () => {
    const env = getBenchmarkTestEnv("sqlite", { USE_REDIS: "true" });

    expect(env.BENCHMARK_NO_REDIS).toBe("0");
    expect(env.REDIS_HOST).toBe("127.0.0.1");
    expect(env.REDIS_PORT).toBe("6379");
    expect("REDIS_PASSWORD" in env).toBe(false);
    expect(env.REDIS_PASSWORD).toBeUndefined();
  });

  it("derives Redis coordinates from process.env when overrides omit them", () => {
    process.env.REDIS_HOST = "env-redis";
    process.env.REDIS_PORT = "6390";
    process.env.REDIS_PASSWORD = "env-secret";

    const fromEnv = getBenchmarkTestEnv("sqlite", { USE_REDIS: "true" });
    expect(fromEnv.REDIS_HOST).toBe("env-redis");
    expect(fromEnv.REDIS_PORT).toBe("6390");
    expect(fromEnv.REDIS_PASSWORD).toBe("env-secret");

    const overridden = getBenchmarkTestEnv("sqlite", {
      USE_REDIS: "true",
      REDIS_HOST: "override-host",
      REDIS_PORT: "6399",
      REDIS_PASSWORD: "override-pass",
    });
    expect(overridden.REDIS_HOST).toBe("override-host");
    expect(overridden.REDIS_PORT).toBe("6399");
    expect(overridden.REDIS_PASSWORD).toBe("override-pass");
  });

  it("does not emit Redis coordinates for non-Redis benchmark runs", () => {
    process.env.REDIS_HOST = "should-not-leak";
    process.env.REDIS_PORT = "6390";
    process.env.REDIS_PASSWORD = "should-not-leak";

    const env = getBenchmarkTestEnv("sqlite");

    expect(env.BENCHMARK_NO_REDIS).toBe("1");
    expect(env.REDIS_HOST).toBeUndefined();
    expect(env.REDIS_PORT).toBeUndefined();
    expect(env.REDIS_PASSWORD).toBeUndefined();
  });
});
