/**
 * @file tests/unit/scripts/chaos-rolling-restart-soak.test.ts
 * @description Unit tests for the rolling-restart & chaos soak harness
 * (`scripts/test/chaos-rolling-restart-soak.ts`).
 *
 * Features:
 * - Verifies `evaluateRollingRestartSoak` passes on clean 503 + Connection: close + Retry-After drain
 * - Verifies `evaluateRollingRestartSoak` fails on unexpected 500s during drain
 * - Verifies `evaluateRollingRestartSoak` fails on dropped pre-drain writes
 * - Verifies `evaluateRollingRestartSoak` fails on missing `Connection: close` or `Retry-After` headers
 * - Verifies `detectRssLeak` passes on bounded RSS and fails when delta exceeds ceiling
 * - Verifies CLI arg parsing and `--dry-run` execution
 */

import { describe, expect, it } from "vitest";
import {
  detectRssLeak,
  evaluateRollingRestartSoak,
  parseChaosSoakArgs,
  runChaosRollingRestartSoak,
  summarizeChaosSoakReport,
  type RollingRestartCycleTelemetry,
} from "../../../scripts/test/chaos-rolling-restart-soak";

const MIB = 1024 * 1024;

function makeCleanCycle(cycle: number, rssBytes = 128 * MIB): RollingRestartCycleTelemetry {
  return {
    cycle,
    writesInitiated: 10,
    writesCompleted: 10,
    unexpected5xxCount: 0,
    drainResponses: [
      {
        status: 503,
        connectionHeader: "close",
        retryAfterHeader: "2",
        path: "/api/collections/posts",
      },
    ],
    rssBeforeBytes: rssBytes,
    rssAfterBytes: rssBytes + 2 * MIB,
    drainDurationMs: 45,
  };
}

describe("chaos-rolling-restart-soak", () => {
  describe("evaluateRollingRestartSoak", () => {
    it("passes on clean rolling restart with 503 + Connection: close + Retry-After", () => {
      const cycles = [makeCleanCycle(1, 100 * MIB), makeCleanCycle(2, 102 * MIB)];
      const report = evaluateRollingRestartSoak(cycles, { maxRssDeltaMb: 32 });

      expect(report.passed).toBe(true);
      expect(report.cyclesEvaluated).toBe(2);
      expect(report.totalWritesInitiated).toBe(20);
      expect(report.totalWritesCompleted).toBe(20);
      expect(report.totalDroppedWrites).toBe(0);
      expect(report.totalUnexpected5xx).toBe(0);
      expect(report.totalDrain503Responses).toBe(2);
      expect(report.failures).toEqual([]);
      expect(summarizeChaosSoakReport(report)).toContain("PASS");
    });

    it("fails when an unexpected 500 occurs during drain", () => {
      const cycle = makeCleanCycle(1);
      cycle.drainResponses = [
        {
          status: 500,
          connectionHeader: "close",
          retryAfterHeader: "1",
          path: "/api/entries",
        },
      ];

      const report = evaluateRollingRestartSoak([cycle], { maxRssDeltaMb: 64 });

      expect(report.passed).toBe(false);
      expect(report.totalUnexpected5xx).toBe(1);
      expect(report.failures.some((f) => f.code === "UNEXPECTED_5XX")).toBe(true);
      expect(summarizeChaosSoakReport(report)).toContain("FAIL");
    });

    it("fails when pre-drain writes are dropped", () => {
      const cycle = makeCleanCycle(1);
      cycle.writesInitiated = 10;
      cycle.writesCompleted = 8;

      const report = evaluateRollingRestartSoak([cycle], { maxRssDeltaMb: 64 });

      expect(report.passed).toBe(false);
      expect(report.totalDroppedWrites).toBe(2);
      expect(report.failures.some((f) => f.code === "DROPPED_WRITES")).toBe(true);
    });

    it("fails when 503 drain response is missing Connection: close header", () => {
      const cycle = makeCleanCycle(1);
      cycle.drainResponses = [
        {
          status: 503,
          connectionHeader: "keep-alive",
          retryAfterHeader: "1",
          path: "/api/health",
        },
      ];

      const report = evaluateRollingRestartSoak([cycle], { maxRssDeltaMb: 64 });

      expect(report.passed).toBe(false);
      expect(report.failures.some((f) => f.code === "MISSING_CONNECTION_CLOSE")).toBe(true);
    });

    it("fails when 503 drain response is missing Retry-After header", () => {
      const cycle = makeCleanCycle(1);
      cycle.drainResponses = [
        {
          status: 503,
          connectionHeader: "close",
          retryAfterHeader: null,
          path: "/api/health",
        },
      ];

      const report = evaluateRollingRestartSoak([cycle], { maxRssDeltaMb: 64 });

      expect(report.passed).toBe(false);
      expect(report.failures.some((f) => f.code === "MISSING_RETRY_AFTER")).toBe(true);
    });
  });

  describe("detectRssLeak", () => {
    it("passes when RSS growth stays within the configured ceiling", () => {
      const result = detectRssLeak(
        [
          { cycle: 0, rssBytes: 100 * MIB },
          { cycle: 1, rssBytes: 112 * MIB },
          { cycle: 2, rssBytes: 118 * MIB },
        ],
        32,
      );

      expect(result.passed).toBe(true);
      expect(result.deltaMb).toBe(18);
      expect(result.reason).toBeUndefined();
    });

    it("fails when RSS delta exceeds the configured ceiling", () => {
      const result = detectRssLeak(
        [
          { cycle: 0, rssBytes: 100 * MIB },
          { cycle: 1, rssBytes: 140 * MIB },
          { cycle: 2, rssBytes: 185 * MIB },
        ],
        64,
      );

      expect(result.passed).toBe(false);
      expect(result.deltaMb).toBe(85);
      expect(result.reason).toContain("exceeded ceiling");
    });
  });

  describe("CLI args and dry-run", () => {
    it("parses --dry-run, --cycles, and --max-rss-delta-mb flags", () => {
      const opts = parseChaosSoakArgs(["--dry-run", "--cycles=5", "--max-rss-delta-mb=48"]);
      expect(opts).toEqual({ dryRun: true, cycles: 5, maxRssDeltaMb: 48 });
    });

    it("executes dry-run soak and produces a passing report", async () => {
      const report = await runChaosRollingRestartSoak({
        dryRun: true,
        cycles: 2,
        maxRssDeltaMb: 64,
      });
      expect(report.passed).toBe(true);
      expect(report.cyclesEvaluated).toBe(2);
    });
  });
});
