/**
 * @file tests/unit/databases/private-config-schema.test.ts
 * @description Pins the private-config media concurrency ceiling.
 *
 * Features:
 * - A hand-edited `CONCURRENT_UPLOAD_SIZE` above the worker ceiling is clamped
 *   at the schema boundary, so every consumer of the parsed config is bounded.
 * - Valid values survive, fractions are floored, and zero is rejected.
 */

import { describe, expect, it } from "vitest";
import { safeParse } from "valibot";
import { privateConfigSchema } from "@src/databases/private-config-schema";
import { MAX_MEDIA_CONCURRENCY } from "@utils/media/media-concurrency";

const BASE = {
  DB_TYPE: "sqlite" as const,
  DB_HOST: "127.0.0.1",
  DB_NAME: "svelty_test",
  JWT_SECRET_KEY: "j".repeat(32),
  ENCRYPTION_KEY: "e".repeat(32),
};

function parseConcurrency(value: unknown) {
  return safeParse(privateConfigSchema, { ...BASE, CONCURRENT_UPLOAD_SIZE: value });
}

describe("privateConfigSchema — CONCURRENT_UPLOAD_SIZE", () => {
  it("clamps a value above the Sharp worker ceiling", () => {
    const parsed = parseConcurrency(100);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.CONCURRENT_UPLOAD_SIZE).toBe(MAX_MEDIA_CONCURRENCY);
    }
  });

  it("keeps a value inside the ceiling and floors a fraction", () => {
    const valid = parseConcurrency(4);
    expect(valid.success).toBe(true);
    if (valid.success) expect(valid.output.CONCURRENT_UPLOAD_SIZE).toBe(4);

    const fractional = parseConcurrency(3.9);
    expect(fractional.success).toBe(true);
    if (fractional.success) expect(fractional.output.CONCURRENT_UPLOAD_SIZE).toBe(3);
  });

  it("coerces a numeric string before clamping", () => {
    const parsed = parseConcurrency("12");
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.CONCURRENT_UPLOAD_SIZE).toBe(MAX_MEDIA_CONCURRENCY);
    }
  });

  it("rejects zero and leaves an absent value unset", () => {
    expect(parseConcurrency(0).success).toBe(false);

    const absent = safeParse(privateConfigSchema, BASE);
    expect(absent.success).toBe(true);
    if (absent.success) expect(absent.output.CONCURRENT_UPLOAD_SIZE).toBeUndefined();
  });
});
