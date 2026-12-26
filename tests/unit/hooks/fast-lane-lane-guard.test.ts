/**
 * @vitest-environment node
 * @file tests/unit/hooks/fast-lane-lane-guard.test.ts
 * @description Fail-safe registry guards for the fast lanes.
 *
 * Features:
 * - heap ratio above 0.95 declines the read and write lanes so the pipeline owns the shed
 * - per-IP read bucket: burst, refill, per-address isolation, header cannot bypass
 * - bounded bucket map with idle pruning; BENCHMARK / BENCH_VERIFY_RAW bypass
 * - an exhausted bucket only declines the lane — it never answers 429/503 itself
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastLaneInput, FastLaneResult } from "@src/hooks/fast-lane.server";
import { FAST_LANE_REGISTRY } from "@utils/server/fast-lane-liveness";

const mocks = vi.hoisted(() => ({
  heapRatio: 0.5,
  isSimpleCollectionRead: vi.fn(() => true),
  tryCollectionReadLane: vi.fn(),
  tryCollectionWriteLane: vi.fn(),
  tryGraphqlWriteLane: vi.fn(),
}));

vi.mock("@utils/heap-pressure", () => ({
  getHeapUsedRatio: () => mocks.heapRatio,
}));

vi.mock("@src/hooks/handle-collection-read-lane", () => ({
  isSimpleCollectionRead: mocks.isSimpleCollectionRead,
  tryCollectionReadLane: mocks.tryCollectionReadLane,
}));

vi.mock("@src/hooks/handle-collection-write-lane", () => ({
  tryCollectionWriteLane: mocks.tryCollectionWriteLane,
  tryGraphqlWriteLane: mocks.tryGraphqlWriteLane,
}));

vi.mock("@src/hooks/lane-state-gate", () => ({
  isLaneServingAllowed: () => true,
}));

type FastLaneModule = typeof import("@src/hooks/fast-lane.server");
type Dispatch = (input: FastLaneInput) => Promise<FastLaneResult | null>;

let nowMs = 1_700_000_000_000;

async function loadGuard(): Promise<{ mod: FastLaneModule; dispatch: Dispatch }> {
  vi.resetModules();
  const mod = await import("@src/hooks/fast-lane.server");
  mod.installFastLanes();
  const dispatch = (globalThis as Record<string, unknown>)[FAST_LANE_REGISTRY] as
    | Dispatch
    | undefined;
  if (!dispatch) throw new Error("fast-lane dispatcher not published");
  return { mod, dispatch };
}

function readInput(overrides: Partial<FastLaneInput> = {}): FastLaneInput {
  return {
    method: "GET",
    url: "/api/collections/posts",
    origin: "http://127.0.0.1:4173",
    headers: { cookie: "auth_sessions=s1" },
    clientAddress: "203.0.113.7",
    ...overrides,
  };
}

function writeInput(overrides: Partial<FastLaneInput> = {}): FastLaneInput {
  return {
    method: "PATCH",
    url: "/api/collections/posts/entry-1",
    origin: "http://127.0.0.1:4173",
    headers: { cookie: "auth_sessions=s1" },
    clientAddress: "203.0.113.7",
    readBody: async () => new TextEncoder().encode(JSON.stringify({ title: "x" })),
    ...overrides,
  };
}

function jsonResponse(body = '{"success":true}', status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

describe("fast-lane registry guards", () => {
  beforeEach(() => {
    mocks.heapRatio = 0.5;
    mocks.isSimpleCollectionRead.mockReset().mockReturnValue(true);
    mocks.tryCollectionReadLane.mockReset().mockImplementation(() => jsonResponse());
    mocks.tryCollectionWriteLane.mockReset().mockImplementation(async () => jsonResponse());
    mocks.tryGraphqlWriteLane.mockReset().mockImplementation(async () => jsonResponse());
    nowMs = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    process.env.SVELTY_FAST_LANE = "1";
    process.env.SVELTY_FAST_LANE_WRITE = "1";
    delete process.env.SVELTY_FAST_LANE_RPM;
    delete process.env.BENCHMARK;
    delete process.env.BENCH_VERIFY_RAW;
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__SVELTY_FAST_LANES__;
    delete process.env.SVELTY_FAST_LANE;
    delete process.env.SVELTY_FAST_LANE_WRITE;
    delete process.env.SVELTY_FAST_LANE_RPM;
    delete process.env.BENCHMARK;
    delete process.env.BENCH_VERIFY_RAW;
    vi.restoreAllMocks();
  });

  it.each([0.9501, 0.97, 1])(
    "declines both lanes above the heap shed ratio (%s)",
    async (ratio) => {
      mocks.heapRatio = ratio;
      const { dispatch } = await loadGuard();

      await expect(dispatch(readInput())).resolves.toBeNull();
      await expect(dispatch(writeInput())).resolves.toBeNull();
      expect(mocks.tryCollectionReadLane).not.toHaveBeenCalled();
      expect(mocks.tryCollectionWriteLane).not.toHaveBeenCalled();
    },
  );

  it("serves both lanes at the heap shed threshold", async () => {
    mocks.heapRatio = 0.95;
    const { dispatch } = await loadGuard();

    await expect(dispatch(readInput())).resolves.toMatchObject({ status: 200 });
    await expect(dispatch(writeInput())).resolves.toMatchObject({ status: 200 });
    expect(mocks.tryCollectionReadLane).toHaveBeenCalledTimes(1);
    expect(mocks.tryCollectionWriteLane).toHaveBeenCalledTimes(1);
  });

  it("declines a read-lane request once the per-IP burst is exhausted", async () => {
    const { dispatch, mod } = await loadGuard();
    const { burst } = mod.getFastLaneReadBucketStatsForTest();

    for (let i = 0; i < burst; i++) {
      await expect(dispatch(readInput())).resolves.not.toBeNull();
    }
    expect(mocks.tryCollectionReadLane).toHaveBeenCalledTimes(burst);

    // Declined, not rejected: the pipeline's real limiter owns the 429.
    await expect(dispatch(readInput())).resolves.toBeNull();
    expect(mocks.tryCollectionReadLane).toHaveBeenCalledTimes(burst);
  });

  it("serves again after the bucket refills", async () => {
    const { dispatch, mod } = await loadGuard();
    const { burst } = mod.getFastLaneReadBucketStatsForTest();

    for (let i = 0; i < burst; i++) await dispatch(readInput());
    await expect(dispatch(readInput())).resolves.toBeNull();

    nowMs += 1_000; // 600/min = 10 tokens per second
    await expect(dispatch(readInput())).resolves.not.toBeNull();
    expect(mocks.tryCollectionReadLane).toHaveBeenCalledTimes(burst + 1);
  });

  it("buckets per clientAddress and ignores forwarding headers", async () => {
    const { dispatch, mod } = await loadGuard();
    const { burst } = mod.getFastLaneReadBucketStatsForTest();

    for (let i = 0; i < burst; i++) await dispatch(readInput());
    await expect(dispatch(readInput())).resolves.toBeNull();

    // A different resolved address has its own burst.
    await expect(dispatch(readInput({ clientAddress: "203.0.113.8" }))).resolves.not.toBeNull();

    // A spoofed header cannot mint a fresh bucket for the exhausted address.
    await expect(
      dispatch(
        readInput({
          headers: { cookie: "auth_sessions=s1", "x-forwarded-for": "198.51.100.9" },
        }),
      ),
    ).resolves.toBeNull();
  });

  it("extracts the read lane's closed cookie set, falls back for other names, and caches by header", async () => {
    const { dispatch } = await loadGuard();
    const jars: Array<{ get(name: string): string | undefined }> = [];
    const reads: Array<Record<string, string | undefined>> = [];

    mocks.tryCollectionReadLane.mockImplementation(
      ({ event }: { event: { cookies: { get(name: string): string | undefined } } }) => {
        jars.push(event.cookies);
        reads.push({
          preview: event.cookies.get("preview"),
          previewMode: event.cookies.get("preview_mode"),
          sveltyPreview: event.cookies.get("svelty_preview"),
          session: event.cookies.get("auth_sessions"),
          hostSession: event.cookies.get("__Host-auth_sessions"),
          secureSession: event.cookies.get("__Secure-auth_sessions"),
          other: event.cookies.get("other_cookie"),
          missing: event.cookies.get("missing_cookie"),
        });
        return jsonResponse();
      },
    );

    const headers = {
      cookie:
        "other_cookie=o; preview=true; preview_mode=true; svelty_preview=true; auth_sessions=s1; __Host-auth_sessions=h; __Secure-auth_sessions=s2",
    };
    await dispatch(readInput({ headers }));
    await dispatch(readInput({ headers }));

    const expected = {
      preview: "true",
      previewMode: "true",
      sveltyPreview: "true",
      session: "s1",
      hostSession: "h",
      secureSession: "s2",
      other: "o",
      missing: undefined,
    };
    expect(reads).toEqual([expected, expected]);
    expect(jars[0]).toBe(jars[1]);
  });

  it("never buckets write-lane traffic", async () => {
    const { dispatch, mod } = await loadGuard();
    const { burst } = mod.getFastLaneReadBucketStatsForTest();

    for (let i = 0; i < burst + 50; i++) await dispatch(writeInput());
    expect(mocks.tryCollectionWriteLane).toHaveBeenCalledTimes(burst + 50);
  });

  it("bounds the bucket map and prunes idle entries", async () => {
    const { dispatch, mod } = await loadGuard();
    const { cap } = mod.getFastLaneReadBucketStatsForTest();
    // 204 keeps the boundedness loop off the body-decoding path.
    mocks.tryCollectionReadLane.mockImplementation(() => new Response(null, { status: 204 }));

    const inFlight: Promise<FastLaneResult | null>[] = [];
    for (let i = 0; i < cap; i++) {
      const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      inFlight.push(dispatch(readInput({ clientAddress: ip })));
    }
    await Promise.all(inFlight);
    expect(mod.getFastLaneReadBucketStatsForTest().size).toBe(cap);

    // At the cap with no stale entry, a first-seen address falls through.
    await expect(dispatch(readInput({ clientAddress: "203.0.113.250" }))).resolves.toBeNull();
    expect(mod.getFastLaneReadBucketStatsForTest().size).toBe(cap);

    // Past the idle window the map is pruned and the address is admitted.
    nowMs += 61_000;
    await expect(dispatch(readInput({ clientAddress: "203.0.113.250" }))).resolves.not.toBeNull();
    expect(mod.getFastLaneReadBucketStatsForTest().size).toBe(1);
  });

  it("resetFastLaneRateLimitForTest restores a full burst", async () => {
    const { dispatch, mod } = await loadGuard();
    const { burst } = mod.getFastLaneReadBucketStatsForTest();

    for (let i = 0; i < burst; i++) await dispatch(readInput());
    await expect(dispatch(readInput())).resolves.toBeNull();

    mod.resetFastLaneRateLimitForTest();
    await expect(dispatch(readInput())).resolves.not.toBeNull();
  });

  it.each(["BENCHMARK", "BENCH_VERIFY_RAW"])(
    "bypasses the read bucket for %s runs",
    async (flag) => {
      if (flag === "BENCHMARK") process.env.BENCHMARK = "true";
      else process.env.BENCH_VERIFY_RAW = "1";
      const { dispatch, mod } = await loadGuard();
      const { burst } = mod.getFastLaneReadBucketStatsForTest();

      for (let i = 0; i < burst + 50; i++) {
        await expect(dispatch(readInput())).resolves.not.toBeNull();
      }
      expect(mocks.tryCollectionReadLane).toHaveBeenCalledTimes(burst + 50);
    },
  );
});
