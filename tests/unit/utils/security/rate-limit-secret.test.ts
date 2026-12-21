import { describe, expect, it } from "vitest";
import { resolveRateLimitSecret } from "@utils/security/rate-limit-secret";

const secret32 = "a".repeat(32);

describe("resolveRateLimitSecret", () => {
  it("uses RATE_LIMIT_SECRET in production", () => {
    expect(resolveRateLimitSecret({ NODE_ENV: "production", RATE_LIMIT_SECRET: secret32 })).toBe(
      secret32,
    );
  });

  it("fails closed in production when RATE_LIMIT_SECRET is missing or too short", () => {
    expect(() => resolveRateLimitSecret({ NODE_ENV: "production" })).toThrow(/RATE_LIMIT_SECRET/);
    expect(() =>
      resolveRateLimitSecret({ NODE_ENV: "production", RATE_LIMIT_SECRET: "short" }),
    ).toThrow(/at least 32 bytes/);
  });

  it("rejects a RATE_LIMIT_SECRET shared with JWT_SECRET_KEY in production", () => {
    expect(() =>
      resolveRateLimitSecret({
        NODE_ENV: "production",
        RATE_LIMIT_SECRET: secret32,
        JWT_SECRET_KEY: secret32,
      }),
    ).toThrow(/distinct from JWT_SECRET_KEY/);
  });

  it("keeps a deterministic development fallback without relying on an undefined JWT", () => {
    const first = resolveRateLimitSecret({});
    const second = resolveRateLimitSecret({});
    expect(first).toBe(second);
    expect(first).not.toContain("undefined");
    expect(resolveRateLimitSecret({ JWT_SECRET_KEY: secret32 })).toBe(`${secret32}-ratelimit`);
  });
});
