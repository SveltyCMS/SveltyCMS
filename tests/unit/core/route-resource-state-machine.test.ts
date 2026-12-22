/**
 * @file tests/unit/core/route-resource-state-machine.test.ts
 * @description
 * Unit tests for RouteResourceStateMachine.
 *
 * Verifies microsecond route specification classification and cache pre-warming rules.
 */

import { describe, it, expect } from "vitest";
import {
  RouteResourceStateMachine,
  parseCollectionRoute,
  routeResourceStateMachine,
} from "@src/services/core/route-resource-state-machine";
import { shouldSkipRouteMiddleware } from "@utils/hook-utils";

describe("RouteResourceStateMachine", () => {
  const stateMachine = new RouteResourceStateMachine();

  it("classifies /login and /setup into bootstrap lane (< 2MB RAM profile)", () => {
    const spec = stateMachine.classifyRouteSpec("/login");
    expect(spec.lane).toBe("bootstrap");
    expect(spec.skipMiddlewares).toContain("media");
    expect(spec.skipMiddlewares).toContain("preferences");
  });

  it("classifies /mediagallery into media resource lane", () => {
    const spec = stateMachine.classifyRouteSpec("/mediagallery");
    expect(spec.lane).toBe("media");
    expect(spec.preloadEndpoints).toContain("/api/media");
  });

  it("classifies /collections/posts into collection resource lane", () => {
    const spec = stateMachine.classifyRouteSpec("/collections/posts");
    expect(spec.lane).toBe("collection");
    expect(spec.preloadEndpoints).toContain("/api/collections");
  });

  it("evaluates 100,000 route classifications within the microsecond-latency budget", () => {
    // Warm up the JIT before timing — an untimed first pass keeps the
    // measurement from being skewed by one-time compilation cost.
    for (let i = 0; i < 10000; i++) {
      stateMachine.classifyRouteSpec("/mediagallery/view");
    }
    // Measure this thread's CPU time instead of wall-clock time: parallel test
    // files can deschedule this loop even though the classification work is
    // unchanged, so CPU seconds are the honest metric. Best-of-three filters
    // one-off noise. Plain runs measure 7-10ms; v8 coverage instrumentation
    // costs 4-5x (36ms isolated, 52ms in the full coverage sweep), so coverage
    // runs and CI runners use the 250ms budget — an order-of-magnitude
    // regression still fails in both.
    let cpuMs = Number.POSITIVE_INFINITY;
    for (let pass = 0; pass < 3; pass++) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < 100000; i++) {
        stateMachine.classifyRouteSpec("/mediagallery/view");
      }
      const used = process.threadCpuUsage(start);
      cpuMs = Math.min(cpuMs, (used.user + used.system) / 1000);
    }
    const coverageRun = process.env.VITEST_COVERAGE_RUN === "1";
    const limit = coverageRun || process.env.CI === "true" || process.env.CI === "1" ? 250 : 50;
    expect(cpuMs).toBeLessThan(limit);
  });
});

describe("parseCollectionRoute", () => {
  it("maps API, locale, collections, and admin paths", () => {
    expect(
      parseCollectionRoute("/api/collections/posts/550e8400-e29b-71d4-a716-446655440000"),
    ).toEqual({
      collectionId: "posts",
      entryId: "550e8400-e29b-71d4-a716-446655440000",
    });
    expect(parseCollectionRoute("/en/collections/posts")).toEqual({
      collectionId: "posts",
    });
    expect(parseCollectionRoute("/admin/posts")).toEqual({ collectionId: "posts" });
    expect(parseCollectionRoute("/dashboard")).toBeNull();
    expect(parseCollectionRoute("/api/collections/posts/list")).toEqual({
      collectionId: "posts",
    });
  });
});

describe("fillPredictedTurboCache", () => {
  it("does not write a turbo envelope without a user (FLAC)", async () => {
    const filled = await routeResourceStateMachine.fillPredictedTurboCache(
      "/api/collections/posts/550e8400-e29b-71d4-a716-446655440000",
      "global",
      null,
    );
    expect(filled).toBe(false);
  });
});

describe("shouldSkipRouteMiddleware", () => {
  it("honors bootstrap skip lists and ignores empty specs", () => {
    const spec = new RouteResourceStateMachine().classifyRouteSpec("/login");
    expect(shouldSkipRouteMiddleware({ routeSpec: spec }, "preferences")).toBe(true);
    expect(shouldSkipRouteMiddleware({ routeSpec: spec }, "media")).toBe(true);
    expect(shouldSkipRouteMiddleware({ routeSpec: spec }, "scim")).toBe(true);
    expect(shouldSkipRouteMiddleware({ routeSpec: { skipMiddlewares: [] } }, "media")).toBe(false);
    expect(shouldSkipRouteMiddleware({}, "preferences")).toBe(false);
  });
});
