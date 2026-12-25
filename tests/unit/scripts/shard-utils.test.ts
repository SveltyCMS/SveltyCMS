/**
 * @file tests/unit/scripts/shard-utils.test.ts
 * @description Unit tests for local test sharding helpers and TEST_SHARD_ID path isolation.
 *
 * ### Features:
 * - parseShardCount() boundary and validation tests
 * - partitionItemsRoundRobin() balance and edge-case tests
 * - rewriteStorageStateOrigin() cookie preservation and origin replacement tests
 * - mergePlaywrightJsonReports() empty, summation, startTime, and parallel duration tests
 * - resolveTestShardId() / getCollectionsPath() / resolveCompiledCollectionsPath() / paths.* isolation tests
 */

import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseId } from "@src/content/types";
import {
  mergePlaywrightJsonReports,
  parseShardCount,
  partitionItemsRoundRobin,
  rewriteStorageStateOrigin,
} from "../../../scripts/runs/shard-utils";
import {
  resolveCompiledCollectionsPath,
  resolveTestShardId as reexportedResolveTestShardId,
} from "@utils/benchmark-sandbox";
import { sveltyContext } from "@utils/context";
import { paths } from "@utils/path-resolver";
import { resolveTestShardId } from "@utils/private-config-policy";
import { getCollectionsPath } from "@utils/tenant.server";

const ENV_KEYS = [
  "TEST_MODE",
  "NODE_ENV",
  "VITEST",
  "BUN_TEST",
  "BENCHMARK",
  "BENCHMARK_PROFILE",
  "PLAYWRIGHT_TEST",
  "COMPILE_ALL_ADAPTERS",
  "SVELTY_PRECHECK",
  "TEST_SHARD_ID",
  "COLLECTIONS_DIR",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const originalEnv: Record<EnvKey, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<EnvKey, string | undefined>;

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const val = originalEnv[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

function clearHarnessEnv(): void {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

describe("parseShardCount", () => {
  it("defaults to 1 when undefined or blank", () => {
    expect(parseShardCount(undefined)).toBe(1);
    expect(parseShardCount("")).toBe(1);
    expect(parseShardCount("   ")).toBe(1);
  });

  it("parses strict positive integers within maxShards", () => {
    expect(parseShardCount("1")).toBe(1);
    expect(parseShardCount("4")).toBe(4);
    expect(parseShardCount(" 16 ")).toBe(16);
    expect(parseShardCount("8", { maxShards: 8 })).toBe(8);
  });

  it("computes auto shard count from cpuCount and caps at 6 and maxShards", () => {
    expect(parseShardCount("auto", { cpuCount: 2 })).toBe(1);
    expect(parseShardCount("AUTO", { cpuCount: 4 })).toBe(1);
    expect(parseShardCount(" Auto ", { cpuCount: 12 })).toBe(3);
    expect(parseShardCount("auto", { cpuCount: 64 })).toBe(6);
    expect(parseShardCount("auto", { cpuCount: 64, maxShards: 4 })).toBe(4);
  });

  it("throws on invalid or out-of-range values", () => {
    expect(() => parseShardCount("0")).toThrow(/out of range/i);
    expect(() => parseShardCount("-1")).toThrow(/invalid shard count/i);
    expect(() => parseShardCount("abc")).toThrow(/invalid shard count/i);
    expect(() => parseShardCount("1.5")).toThrow(/invalid shard count/i);
    expect(() => parseShardCount("99")).toThrow(/out of range/i);
    expect(() => parseShardCount("5", { maxShards: 4 })).toThrow(/out of range/i);
    expect(() => parseShardCount("2", { maxShards: 0 })).toThrow(/maxShards/i);
  });
});

describe("partitionItemsRoundRobin", () => {
  it("returns empty array for empty input", () => {
    expect(partitionItemsRoundRobin([], 4)).toEqual([]);
  });

  it("caps bucket count to items length when shardCount exceeds items", () => {
    expect(partitionItemsRoundRobin(["a", "b"], 5)).toEqual([["a"], ["b"]]);
  });

  it("distributes items evenly in round-robin order", () => {
    expect(partitionItemsRoundRobin([0, 1, 2, 3, 4, 5, 6], 3)).toEqual([
      [0, 3, 6],
      [1, 4],
      [2, 5],
    ]);
  });

  it("throws when shardCount is invalid", () => {
    expect(() => partitionItemsRoundRobin(["a"], 0)).toThrow(/invalid shardCount/i);
    expect(() => partitionItemsRoundRobin(["a"], -2)).toThrow(/invalid shardCount/i);
    expect(() => partitionItemsRoundRobin(["a"], 1.5)).toThrow(/invalid shardCount/i);
  });
});

describe("rewriteStorageStateOrigin", () => {
  it("rewrites matching origins while preserving cookies and other origins", () => {
    const input = JSON.stringify({
      cookies: [{ name: "session", value: "abc", domain: "127.0.0.1", path: "/" }],
      origins: [
        {
          origin: "http://127.0.0.1:4173",
          localStorage: [{ name: "theme", value: "dark" }],
        },
        {
          origin: "http://example.org",
          localStorage: [{ name: "keep", value: "yes" }],
        },
      ],
    });

    const output = rewriteStorageStateOrigin(
      input,
      "http://127.0.0.1:4173",
      "http://127.0.0.1:4201",
    );
    const parsed = JSON.parse(output) as {
      cookies: Array<{ name: string; value: string }>;
      origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
    };

    expect(parsed.cookies).toEqual([
      { name: "session", value: "abc", domain: "127.0.0.1", path: "/" },
    ]);
    expect(parsed.origins).toEqual([
      {
        origin: "http://127.0.0.1:4201",
        localStorage: [{ name: "theme", value: "dark" }],
      },
      {
        origin: "http://example.org",
        localStorage: [{ name: "keep", value: "yes" }],
      },
    ]);
  });

  it("throws if storageState root is not a plain object", () => {
    expect(() =>
      rewriteStorageStateOrigin("[]", "http://127.0.0.1:4173", "http://127.0.0.1:4201"),
    ).toThrow(/expected a root object/i);
  });
});

describe("mergePlaywrightJsonReports", () => {
  it("returns an empty valid report for empty input", () => {
    expect(mergePlaywrightJsonReports([])).toEqual({
      config: {},
      suites: [],
      errors: [],
      stats: {
        expected: 0,
        unexpected: 0,
        flaky: 0,
        skipped: 0,
        duration: 0,
      },
    });
  });

  it("merges suites/errors, sums counts, picks earliest startTime and max duration", () => {
    const merged = mergePlaywrightJsonReports([
      {
        config: { workers: 2, rootDir: "tests/e2e" },
        suites: [{ title: "suite-1" }],
        errors: [{ message: "err-1" }],
        stats: {
          expected: 10,
          unexpected: 1,
          flaky: 0,
          skipped: 2,
          startTime: "2026-12-25T10:00:05.000Z",
          duration: 12000,
        },
      },
      {
        config: { workers: 99 },
        suites: [{ title: "suite-2" }, { title: "suite-3" }],
        errors: [{ message: "err-2" }],
        stats: {
          expected: 7,
          unexpected: 0,
          flaky: 1,
          skipped: 3,
          startTime: "2026-12-25T10:00:01.000Z",
          duration: 18500,
        },
      },
    ]);

    expect(merged).toEqual({
      config: { workers: 2, rootDir: "tests/e2e" },
      suites: [{ title: "suite-1" }, { title: "suite-2" }, { title: "suite-3" }],
      errors: [{ message: "err-1" }, { message: "err-2" }],
      stats: {
        expected: 17,
        unexpected: 1,
        flaky: 1,
        skipped: 5,
        startTime: "2026-12-25T10:00:01.000Z",
        duration: 18500,
      },
    });
  });
});

describe("resolveTestShardId and path isolation", () => {
  afterEach(() => {
    restoreEnv();
  });

  it("re-exports resolveTestShardId from benchmark-sandbox", () => {
    expect(reexportedResolveTestShardId).toBe(resolveTestShardId);
  });

  it("returns null outside automated test harnesses even with valid TEST_SHARD_ID", () => {
    expect(resolveTestShardId({ TEST_SHARD_ID: "shard-2" })).toBeNull();
    clearHarnessEnv();
    process.env.TEST_SHARD_ID = "shard-2";
    expect(resolveTestShardId()).toBeNull();
  });

  it("rejects traversal, spaces, and overlong shard IDs", () => {
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: "../live" })).toBeNull();
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: "shard/1" })).toBeNull();
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: "shard 1" })).toBeNull();
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: "" })).toBeNull();
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: "a".repeat(25) })).toBeNull();
    expect(resolveTestShardId({ TEST_MODE: "true", TEST_SHARD_ID: " shard_2-A " })).toBe(
      "shard_2-A",
    );
  });

  it("isolates collections and compiled paths under test-collections/<shardId>", () => {
    clearHarnessEnv();
    process.env.TEST_MODE = "true";
    process.env.TEST_SHARD_ID = "shard-2";

    const cwd = process.cwd();
    const expectedFlatCollections = path.join(cwd, "config", "test-collections", "shard-2");
    const expectedTenantCollections = path.join(
      cwd,
      "config",
      "acme",
      "test-collections",
      "shard-2",
    );
    const expectedCompiled = path.join(cwd, ".compiledCollections", "test-collections", "shard-2");
    const expectedTenantCompiled = path.join(expectedCompiled, "acme");

    expect(getCollectionsPath()).toBe(expectedFlatCollections);
    expect(getCollectionsPath("acme")).toBe(expectedTenantCollections);
    expect(resolveCompiledCollectionsPath()).toBe(expectedCompiled);
    expect(resolveCompiledCollectionsPath("acme")).toBe(expectedTenantCompiled);
    expect(paths.getCollections()).toBe(expectedFlatCollections);
    expect(paths.getCompiledCollections()).toBe(expectedCompiled);

    sveltyContext.run(
      { tenantId: "acme" as DatabaseId, requestId: "req-1", userId: null, permissions: [] },
      () => {
        expect(paths.getCollections()).toBe(expectedTenantCollections);
      },
    );
  });

  it("falls back to unsharded test-collections when TEST_SHARD_ID is invalid", () => {
    clearHarnessEnv();
    process.env.TEST_MODE = "true";
    process.env.TEST_SHARD_ID = "../live";

    const cwd = process.cwd();
    expect(getCollectionsPath()).toBe(path.join(cwd, "config", "test-collections"));
    expect(resolveCompiledCollectionsPath()).toBe(
      path.join(cwd, ".compiledCollections", "test-collections"),
    );
    expect(paths.getCollections()).toBe(path.join(cwd, "config", "test-collections"));
    expect(paths.getCompiledCollections()).toBe(
      path.join(cwd, ".compiledCollections", "test-collections"),
    );
  });
});
