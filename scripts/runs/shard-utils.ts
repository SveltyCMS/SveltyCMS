/**
 * @file scripts/runs/shard-utils.ts
 * @description Pure helpers for local parallel test sharding (integration & Playwright E2E).
 *
 * ### Features:
 * - parseShardCount() — strict integer / "auto" shard sizing with upper bound
 * - partitionItemsRoundRobin() — deterministic balanced bucket assignment
 * - rewriteStorageStateOrigin() — retarget Playwright storageState origins between shard ports
 * - mergePlaywrightJsonReports() — combine per-shard Playwright JSON reports preserving wall-clock stats
 */

import os from "node:os";

const DEFAULT_MAX_SHARDS = 16;
const AUTO_MAX_SHARDS = 6;
const CPUS_PER_AUTO_SHARD = 4;
const STRICT_DIGITS_RE = /^\d+$/;

export interface ParseShardCountOptions {
  maxShards?: number;
  cpuCount?: number;
}

/**
 * Parses a shard count string from CLI flags or environment variables.
 * - `undefined` or blank -> `1`
 * - `"auto"` (case-insensitive) -> capped CPU-derived count in `[1, min(6, maxShards)]`
 * - strict base-10 integer string -> must be in `[1, maxShards]`
 */
export function parseShardCount(
  raw: string | undefined,
  opts: ParseShardCountOptions = {},
): number {
  const maxShards = opts.maxShards ?? DEFAULT_MAX_SHARDS;
  if (!Number.isInteger(maxShards) || maxShards < 1) {
    throw new Error(`Invalid maxShards value: ${String(maxShards)}. Expected integer >= 1.`);
  }

  if (raw === undefined) return 1;
  const trimmed = raw.trim();
  if (trimmed === "") return 1;

  if (trimmed.toLowerCase() === "auto") {
    const cpuCount = opts.cpuCount ?? os.cpus().length;
    const derived = Math.max(1, Math.floor(cpuCount / CPUS_PER_AUTO_SHARD));
    return Math.min(maxShards, Math.min(AUTO_MAX_SHARDS, derived));
  }

  if (!STRICT_DIGITS_RE.test(trimmed)) {
    throw new Error(
      `Invalid shard count "${raw}". Expected "auto" or an integer between 1 and ${maxShards}.`,
    );
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxShards) {
    throw new Error(
      `Shard count "${raw}" is out of range. Expected an integer between 1 and ${maxShards}.`,
    );
  }

  return parsed;
}

/**
 * Deterministically distributes items across up to `shardCount` buckets in round-robin order.
 * Returns `[]` when `items` is empty and caps bucket count to `items.length`.
 */
export function partitionItemsRoundRobin<T>(items: readonly T[], shardCount: number): T[][] {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shardCount ${String(shardCount)}. Expected an integer >= 1.`);
  }

  if (items.length === 0) return [];

  const bucketCount = Math.min(shardCount, items.length);
  const buckets: T[][] = Array.from({ length: bucketCount }, () => []);

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx] as T;
    buckets[idx % bucketCount]!.push(item);
  }

  return buckets;
}

interface StorageStateOriginEntry {
  origin: string;
  [key: string]: unknown;
}

interface StorageStatePayload {
  cookies?: unknown[];
  origins?: StorageStateOriginEntry[];
  [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rewrites matching origin entries in a serialized Playwright `storageState` JSON payload
 * while preserving cookies and all other origins unchanged.
 */
export function rewriteStorageStateOrigin(
  jsonText: string,
  fromOrigin: string,
  toOrigin: string,
): string {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isPlainRecord(parsed)) {
    throw new Error("Invalid Playwright storageState JSON: expected a root object.");
  }

  const state = parsed as StorageStatePayload;
  if (Array.isArray(state.origins)) {
    state.origins = state.origins.map((entry) => {
      if (isPlainRecord(entry) && entry.origin === fromOrigin) {
        return { ...entry, origin: toOrigin };
      }
      return entry;
    });
  }

  return JSON.stringify(state, null, 2);
}

function toFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Merges multiple Playwright JSON reports into a single combined report.
 * - Concatenates `suites` and `errors`
 * - Sums `stats.expected`, `stats.unexpected`, `stats.flaky`, `stats.skipped`
 * - Uses earliest valid ISO `stats.startTime` (if present) and max `stats.duration`
 * - Preserves `config` from the first report
 */
export function mergePlaywrightJsonReports(
  reports: readonly Record<string, unknown>[],
): Record<string, unknown> {
  if (reports.length === 0) {
    return {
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
    };
  }

  const first = reports[0]!;
  const config = isPlainRecord(first.config) ? first.config : {};
  const suites: unknown[] = [];
  const errors: unknown[] = [];

  let expected = 0;
  let unexpected = 0;
  let flaky = 0;
  let skipped = 0;
  let duration = 0;
  let earliestStartTime: string | undefined;
  let earliestStartMs = Number.POSITIVE_INFINITY;

  for (const report of reports) {
    if (Array.isArray(report.suites)) {
      suites.push(...report.suites);
    }
    if (Array.isArray(report.errors)) {
      errors.push(...report.errors);
    }

    if (isPlainRecord(report.stats)) {
      expected += toFiniteNumber(report.stats.expected);
      unexpected += toFiniteNumber(report.stats.unexpected);
      flaky += toFiniteNumber(report.stats.flaky);
      skipped += toFiniteNumber(report.stats.skipped);
      duration = Math.max(duration, toFiniteNumber(report.stats.duration));

      if (typeof report.stats.startTime === "string") {
        const parsedMs = Date.parse(report.stats.startTime);
        if (Number.isFinite(parsedMs) && parsedMs < earliestStartMs) {
          earliestStartMs = parsedMs;
          earliestStartTime = report.stats.startTime;
        }
      }
    }
  }

  const stats: Record<string, unknown> = {
    expected,
    unexpected,
    flaky,
    skipped,
    duration,
  };
  if (earliestStartTime !== undefined) {
    stats.startTime = earliestStartTime;
  }

  return {
    config,
    suites,
    errors,
    stats,
  };
}
