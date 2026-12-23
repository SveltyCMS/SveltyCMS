/**
 * @file tests/unit/rate-limit/endpoint-cost-env.test.ts
 * @description Runtime override of the endpoint cost table via
 * `RATE_ENDPOINT_COST_JSON` (merge, clamp and invalid-JSON fallback).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

describe("RATE_ENDPOINT_COST_JSON override", () => {
  afterEach(() => {
    delete process.env.RATE_ENDPOINT_COST_JSON;
    vi.resetModules();
  });

  it("merges overrides over built-in costs and clamps values to at least 1", async () => {
    process.env.RATE_ENDPOINT_COST_JSON = JSON.stringify({
      "/api/ai": 42,
      "/api/custom": 0,
      "/api/negative": -3,
    });
    vi.resetModules();

    const mod = await import("@utils/rate-limit/endpoint-cost");

    expect(mod.getEndpointCost("/api/ai/chat")).toBe(42);
    expect(mod.getEndpointCost("/api/custom/x")).toBe(1);
    expect(mod.getEndpointCost("/api/negative")).toBe(1);
    expect(mod.getEndpointCost("/api/graphql")).toBe(2);
  });

  it("ignores invalid JSON and keeps the built-in table", async () => {
    process.env.RATE_ENDPOINT_COST_JSON = "{ not json";
    vi.resetModules();

    const mod = await import("@utils/rate-limit/endpoint-cost");

    expect(mod.getEndpointCost("/api/ai")).toBe(10);
    expect(mod.getEndpointCost("/api/auth/login")).toBe(3);
  });
});
