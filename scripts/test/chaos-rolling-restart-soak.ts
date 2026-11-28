/**
 * @file scripts/test/chaos-rolling-restart-soak.ts
 * @description Rolling-restart & chaos soak harness for verifying zero-downtime
 * graceful shutdown resilience, drain-window HTTP semantics, write durability,
 * and bounded RSS memory growth across repeated restart cycles.
 *
 * Features:
 * - Pure deterministic evaluators (`evaluateRollingRestartSoak`, `detectRssLeak`,
 *   `summarizeChaosSoakReport`) for CI gates and unit tests
 * - Verifies `503` + `Connection: close` + `Retry-After` responses during drain
 * - Asserts 0 unexpected 500-class errors and 0 dropped pre-drain writes
 * - Enforces bounded RSS memory growth (`--max-rss-delta-mb=N`)
 * - Runnable CLI supporting `--dry-run`, `--cycles=N`, and `--max-rss-delta-mb=N`
 */

import http from "node:http";
import { fileURLToPath } from "node:url";

const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_CYCLES = 3;
const DEFAULT_MAX_RSS_DELTA_MB = 64;

export interface DrainResponseSample {
  status: number;
  connectionHeader?: string | null;
  retryAfterHeader?: string | null;
  path?: string;
}

export interface RollingRestartCycleTelemetry {
  cycle: number;
  /** Number of writes initiated before the drain window began */
  writesInitiated: number;
  /** Number of pre-drain writes that completed with 2xx before shutdown */
  writesCompleted: number;
  /** Number of unexpected 5xx responses observed outside valid 503 drain rejections */
  unexpected5xxCount: number;
  /** HTTP responses observed during the graceful drain window */
  drainResponses: readonly DrainResponseSample[];
  /** Process RSS in bytes sampled before the restart cycle */
  rssBeforeBytes: number;
  /** Process RSS in bytes sampled after the restart cycle */
  rssAfterBytes: number;
  /** Optional drain duration in milliseconds */
  drainDurationMs?: number;
}

export interface RssSample {
  cycle: number;
  rssBytes: number;
}

export interface RssLeakEvaluation {
  passed: boolean;
  baselineRssMb: number;
  peakRssMb: number;
  finalRssMb: number;
  deltaMb: number;
  maxRssDeltaMb: number;
  reason?: string;
}

export interface RollingRestartSoakThresholds {
  /** Maximum allowed RSS growth in MiB from baseline to peak */
  maxRssDeltaMb: number;
}

export type RollingRestartFailureCode =
  | "UNEXPECTED_5XX"
  | "DROPPED_WRITES"
  | "INVALID_DRAIN_STATUS"
  | "MISSING_CONNECTION_CLOSE"
  | "MISSING_RETRY_AFTER";

export interface RollingRestartCycleFailure {
  cycle: number;
  code: RollingRestartFailureCode;
  message: string;
}

export interface RollingRestartSoakReport {
  passed: boolean;
  cyclesEvaluated: number;
  totalWritesInitiated: number;
  totalWritesCompleted: number;
  totalDroppedWrites: number;
  totalUnexpected5xx: number;
  totalDrain503Responses: number;
  rssEvaluation: RssLeakEvaluation;
  failures: RollingRestartCycleFailure[];
}

export interface ChaosSoakCliOptions {
  dryRun: boolean;
  cycles: number;
  maxRssDeltaMb: number;
}

function roundMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MIB) * 100) / 100;
}

/**
 * Evaluates a series of RSS samples against a maximum allowed MiB delta
 * from the initial baseline sample to the peak observed RSS.
 */
export function detectRssLeak(
  samples: readonly RssSample[],
  maxRssDeltaMb: number = DEFAULT_MAX_RSS_DELTA_MB,
): RssLeakEvaluation {
  if (samples.length === 0) {
    return {
      passed: true,
      baselineRssMb: 0,
      peakRssMb: 0,
      finalRssMb: 0,
      deltaMb: 0,
      maxRssDeltaMb,
    };
  }

  const baselineBytes = samples[0].rssBytes;
  let peakBytes = baselineBytes;
  for (const sample of samples) {
    if (sample.rssBytes > peakBytes) {
      peakBytes = sample.rssBytes;
    }
  }
  const finalBytes = samples[samples.length - 1].rssBytes;
  const rawDeltaMb = (peakBytes - baselineBytes) / BYTES_PER_MIB;
  const deltaMb = Math.round(rawDeltaMb * 100) / 100;
  const passed = rawDeltaMb <= maxRssDeltaMb;

  return {
    passed,
    baselineRssMb: roundMb(baselineBytes),
    peakRssMb: roundMb(peakBytes),
    finalRssMb: roundMb(finalBytes),
    deltaMb,
    maxRssDeltaMb,
    reason: passed
      ? undefined
      : `RSS growth ${deltaMb.toFixed(2)} MiB exceeded ceiling of ${maxRssDeltaMb} MiB`,
  };
}

/**
 * Evaluates rolling-restart soak telemetry across one or more cycles.
 * Enforces zero unexpected 500s, zero dropped pre-drain writes, strict
 * `503` + `Connection: close` + `Retry-After` drain semantics, and bounded RSS.
 */
export function evaluateRollingRestartSoak(
  cycles: readonly RollingRestartCycleTelemetry[],
  thresholds: RollingRestartSoakThresholds = { maxRssDeltaMb: DEFAULT_MAX_RSS_DELTA_MB },
): RollingRestartSoakReport {
  const failures: RollingRestartCycleFailure[] = [];
  let totalWritesInitiated = 0;
  let totalWritesCompleted = 0;
  let totalDroppedWrites = 0;
  let totalUnexpected5xx = 0;
  let totalDrain503Responses = 0;

  for (const cycle of cycles) {
    totalWritesInitiated += cycle.writesInitiated;
    totalWritesCompleted += cycle.writesCompleted;

    const dropped = Math.max(0, cycle.writesInitiated - cycle.writesCompleted);
    totalDroppedWrites += dropped;
    if (dropped > 0) {
      failures.push({
        cycle: cycle.cycle,
        code: "DROPPED_WRITES",
        message: `Cycle ${cycle.cycle}: ${dropped} pre-drain write(s) dropped (${cycle.writesCompleted}/${cycle.writesInitiated} completed)`,
      });
    }

    if (cycle.unexpected5xxCount > 0) {
      totalUnexpected5xx += cycle.unexpected5xxCount;
      failures.push({
        cycle: cycle.cycle,
        code: "UNEXPECTED_5XX",
        message: `Cycle ${cycle.cycle}: observed ${cycle.unexpected5xxCount} unexpected 5xx response(s)`,
      });
    }

    for (const sample of cycle.drainResponses) {
      const target = sample.path ?? "/";
      if (sample.status >= 500 && sample.status !== 503) {
        totalUnexpected5xx += 1;
        failures.push({
          cycle: cycle.cycle,
          code: "UNEXPECTED_5XX",
          message: `Cycle ${cycle.cycle}: drain request to ${target} returned unexpected ${sample.status}`,
        });
        continue;
      }

      if (sample.status !== 503) {
        failures.push({
          cycle: cycle.cycle,
          code: "INVALID_DRAIN_STATUS",
          message: `Cycle ${cycle.cycle}: drain request to ${target} returned ${sample.status}, expected 503`,
        });
        continue;
      }

      totalDrain503Responses += 1;

      const conn = sample.connectionHeader?.trim().toLowerCase() ?? "";
      if (conn !== "close") {
        failures.push({
          cycle: cycle.cycle,
          code: "MISSING_CONNECTION_CLOSE",
          message: `Cycle ${cycle.cycle}: 503 drain response for ${target} missing "Connection: close" header`,
        });
      }

      const retryAfter = sample.retryAfterHeader?.trim() ?? "";
      if (retryAfter.length === 0) {
        failures.push({
          cycle: cycle.cycle,
          code: "MISSING_RETRY_AFTER",
          message: `Cycle ${cycle.cycle}: 503 drain response for ${target} missing "Retry-After" header`,
        });
      }
    }
  }

  const rssSamples: RssSample[] =
    cycles.length === 0
      ? []
      : [
          { cycle: 0, rssBytes: cycles[0].rssBeforeBytes },
          ...cycles.map((c) => ({ cycle: c.cycle, rssBytes: c.rssAfterBytes })),
        ];

  const rssEvaluation = detectRssLeak(rssSamples, thresholds.maxRssDeltaMb);
  const passed = failures.length === 0 && rssEvaluation.passed;

  return {
    passed,
    cyclesEvaluated: cycles.length,
    totalWritesInitiated,
    totalWritesCompleted,
    totalDroppedWrites,
    totalUnexpected5xx,
    totalDrain503Responses,
    rssEvaluation,
    failures,
  };
}

/**
 * Formats a concise human-readable report for terminal and CI logs.
 */
export function summarizeChaosSoakReport(report: RollingRestartSoakReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `[chaos-rolling-restart-soak] ${status}`,
    `  Cycles evaluated:    ${report.cyclesEvaluated}`,
    `  Pre-drain writes:    ${report.totalWritesCompleted}/${report.totalWritesInitiated} completed (${report.totalDroppedWrites} dropped)`,
    `  Drain 503 responses: ${report.totalDrain503Responses}`,
    `  Unexpected 5xx:      ${report.totalUnexpected5xx}`,
    `  RSS delta:           ${report.rssEvaluation.deltaMb.toFixed(2)} MiB / ${report.rssEvaluation.maxRssDeltaMb} MiB ceiling (baseline ${report.rssEvaluation.baselineRssMb.toFixed(2)} MiB -> peak ${report.rssEvaluation.peakRssMb.toFixed(2)} MiB)`,
  ];

  if (!report.rssEvaluation.passed && report.rssEvaluation.reason) {
    lines.push(`  RSS failure:         ${report.rssEvaluation.reason}`);
  }

  for (const failure of report.failures) {
    lines.push(`  Failure [${failure.code}]: ${failure.message}`);
  }

  return lines.join("\n");
}

/**
 * Parses CLI flags: `--dry-run`, `--cycles=N`, `--max-rss-delta-mb=N`.
 */
export function parseChaosSoakArgs(argv: readonly string[]): ChaosSoakCliOptions {
  let dryRun = false;
  let cycles = DEFAULT_CYCLES;
  let maxRssDeltaMb = DEFAULT_MAX_RSS_DELTA_MB;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("--cycles=")) {
      const parsed = Number.parseInt(arg.slice("--cycles=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        cycles = parsed;
      }
    } else if (arg.startsWith("--max-rss-delta-mb=")) {
      const parsed = Number.parseFloat(arg.slice("--max-rss-delta-mb=".length));
      if (Number.isFinite(parsed) && parsed > 0) {
        maxRssDeltaMb = parsed;
      }
    }
  }

  return { dryRun, cycles, maxRssDeltaMb };
}

/**
 * Runs a single in-process ephemeral HTTP rolling-restart cycle on 127.0.0.1:0
 * to exercise real socket draining, 503 + Connection: close + Retry-After
 * rejection, and RSS telemetry without touching live configuration or databases.
 */
async function executeLocalRollingRestartCycle(
  cycle: number,
): Promise<RollingRestartCycleTelemetry> {
  const rssBeforeBytes = process.memoryUsage().rss;
  let shuttingDown = false;
  let writesCompleted = 0;
  const writesInitiated = 2;

  const server = http.createServer((req, res) => {
    if (shuttingDown) {
      res.writeHead(503, {
        "Content-Type": "application/json",
        Connection: "close",
        "Retry-After": "1",
      });
      res.end(JSON.stringify({ error: "Server draining" }));
      return;
    }

    const timer = setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url ?? "/" }));
    }, 25);
    timer.unref?.();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Expected TCP address from local soak server");
  }

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const drainResponses: DrainResponseSample[] = [];
  let unexpected5xxCount = 0;
  const drainStartedAt = Date.now();

  try {
    // Launch pre-drain writes
    const writePromises = Array.from({ length: writesInitiated }, (_, idx) =>
      fetch(`${baseUrl}/api/write/${idx}`, {
        method: "POST",
        headers: { Connection: "close" },
      }),
    );

    // Allow writes to enter handler, then trigger drain
    await new Promise((r) => setTimeout(r, 5));
    shuttingDown = true;

    // Issue a request during the drain window
    const drainRes = await fetch(`${baseUrl}/api/drain-probe`, {
      headers: { Connection: "close" },
    });
    drainResponses.push({
      status: drainRes.status,
      connectionHeader: drainRes.headers.get("connection"),
      retryAfterHeader: drainRes.headers.get("retry-after"),
      path: "/api/drain-probe",
    });

    const settledWrites = await Promise.all(writePromises);
    for (const res of settledWrites) {
      if (res.status >= 200 && res.status < 300) {
        writesCompleted += 1;
      } else if (res.status >= 500) {
        unexpected5xxCount += 1;
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return {
    cycle,
    writesInitiated,
    writesCompleted,
    unexpected5xxCount,
    drainResponses,
    rssBeforeBytes,
    rssAfterBytes: process.memoryUsage().rss,
    drainDurationMs: Date.now() - drainStartedAt,
  };
}

/**
 * Executes the rolling-restart soak harness with the given CLI options.
 */
export async function runChaosRollingRestartSoak(
  options: ChaosSoakCliOptions,
): Promise<RollingRestartSoakReport> {
  const cycles: RollingRestartCycleTelemetry[] = [];

  for (let i = 1; i <= options.cycles; i++) {
    if (options.dryRun) {
      const rss = process.memoryUsage().rss;
      cycles.push({
        cycle: i,
        writesInitiated: 4,
        writesCompleted: 4,
        unexpected5xxCount: 0,
        drainResponses: [
          {
            status: 503,
            connectionHeader: "close",
            retryAfterHeader: "1",
            path: "/api/health",
          },
        ],
        rssBeforeBytes: rss,
        rssAfterBytes: rss,
        drainDurationMs: 0,
      });
    } else {
      cycles.push(await executeLocalRollingRestartCycle(i));
    }
  }

  return evaluateRollingRestartSoak(cycles, {
    maxRssDeltaMb: options.maxRssDeltaMb,
  });
}

const isMainModule =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  const options = parseChaosSoakArgs(process.argv.slice(2));
  runChaosRollingRestartSoak(options)
    .then((report) => {
      console.log(summarizeChaosSoakReport(report));
      if (!report.passed) {
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      console.error("[chaos-rolling-restart-soak] Fatal error:", err);
      process.exitCode = 1;
    });
}
