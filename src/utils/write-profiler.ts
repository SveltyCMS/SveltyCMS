/**
 * @file src/utils/write-profiler.ts
 * @description Gated write-path profiler (PROFILE_WRITE=1). Aggregates span
 * timings in memory and emits compact summaries; per-span stderr streaming is
 * opt-in via PROFILE_WRITE_STREAM=1 so diagnostics never distort the workload.
 *
 * ### Features:
 * - zero overhead when PROFILE_WRITE is unset
 * - preserves synchronous return types for sync callbacks
 * - accurately records timing even on thrown errors (sync & async)
 * - mark-based spans for sync + async work
 * - O(1) span retention (fixed ring buffer) and aggregated percentiles
 * - periodic + shutdown summary lines the benchmark matrix can parse
 */

export const PROFILE_WRITE_ENABLED =
  typeof process !== "undefined" && process.env.PROFILE_WRITE === "1";

/**
 * Per-span stderr streaming is for local debugging only. The benchmark matrix
 * reads the aggregate summaries instead: writing ~10 synchronous stderr lines
 * per write (with the old O(n) `shift()` retention) added measurable lag and a
 * 14 MB server log on a 30 s replica run.
 */
const STREAM_SPANS = PROFILE_WRITE_ENABLED && process.env.PROFILE_WRITE_STREAM === "1";

const MAX_COLLECTED_SPANS = 500;
const MAX_SAMPLES_PER_LABEL = 512;
const SUMMARY_INTERVAL_MS = 1_000;

interface SpanSample {
  label: string;
  ms: number;
}

interface SpanAggregate {
  count: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
  /** Fixed-size reservoir of recent samples (percentile estimate). */
  samples: number[];
  sampleNext: number;
  sampleCount: number;
}

const aggregates = new Map<string, SpanAggregate>();
let summaryDirty = false;

// ── Span collector (fixed ring buffer) ───────────────────────────────────────
let spanRing: Array<SpanSample | undefined> = Array.from(
  { length: MAX_COLLECTED_SPANS },
  () => undefined,
);
let spanRingNext = 0;
let spanRingCount = 0;

function collect(label: string, ms: number): void {
  spanRing[spanRingNext] = { label, ms };
  spanRingNext = (spanRingNext + 1) % MAX_COLLECTED_SPANS;
  if (spanRingCount < MAX_COLLECTED_SPANS) spanRingCount++;
}

/** Drain collected spans (benchmark exportResult attaches them to the entry). */
export function takeProfileSpans(): { label: string; ms: number }[] {
  const out: SpanSample[] = [];
  if (spanRingCount === 0) return out;
  const start = spanRingCount === MAX_COLLECTED_SPANS ? spanRingNext : 0;
  for (let i = 0; i < spanRingCount; i++) {
    const sample = spanRing[(start + i) % MAX_COLLECTED_SPANS];
    if (sample) out.push(sample);
  }
  for (let i = 0; i < MAX_COLLECTED_SPANS; i++) spanRing[i] = undefined;
  spanRingNext = 0;
  spanRingCount = 0;
  return out;
}

function percentile(samples: number[], count: number, p: number): number {
  if (count <= 0) return 0;
  const sorted = samples.slice(0, count).sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] * (1 - (idx - lo)) + sorted[hi] * (idx - lo);
}

function writeStderr(text: string): void {
  if (typeof process !== "undefined" && process.stderr?.write) {
    process.stderr.write(text);
  } else {
    console.warn(text.trim());
  }
}

function flushSummary(): void {
  if (!summaryDirty || aggregates.size === 0) return;
  summaryDirty = false;
  let out = "";
  for (const [label, aggregate] of aggregates) {
    if (aggregate.count === 0) continue;
    const avg = aggregate.totalMs / aggregate.count;
    const p95 = percentile(aggregate.samples, aggregate.sampleCount, 95);
    out += `[WRITE-PROFILE-SUMMARY] label=${label} count=${aggregate.count} avgMs=${avg.toFixed(3)} p95Ms=${p95.toFixed(3)} totalMs=${aggregate.totalMs.toFixed(1)}\n`;
  }
  if (out) writeStderr(out);
}

type ProfilerGlobal = typeof globalThis & {
  __SVELTY_WRITE_PROFILER_TIMER__?: ReturnType<typeof setInterval>;
};

function ensureSummaryTimer(): void {
  const host = globalThis as ProfilerGlobal;
  if (host.__SVELTY_WRITE_PROFILER_TIMER__) return;
  const timer = setInterval(() => flushSummary(), SUMMARY_INTERVAL_MS);
  timer.unref?.();
  host.__SVELTY_WRITE_PROFILER_TIMER__ = timer;
}

function aggregate(label: string, ms: number): void {
  let entry = aggregates.get(label);
  if (!entry) {
    entry = {
      count: 0,
      totalMs: 0,
      minMs: ms,
      maxMs: ms,
      samples: Array.from({ length: MAX_SAMPLES_PER_LABEL }, () => 0),
      sampleNext: 0,
      sampleCount: 0,
    };
    aggregates.set(label, entry);
  }
  entry.count++;
  entry.totalMs += ms;
  if (ms < entry.minMs) entry.minMs = ms;
  if (ms > entry.maxMs) entry.maxMs = ms;
  entry.samples[entry.sampleNext] = ms;
  entry.sampleNext = (entry.sampleNext + 1) % MAX_SAMPLES_PER_LABEL;
  if (entry.sampleCount < MAX_SAMPLES_PER_LABEL) entry.sampleCount++;
  summaryDirty = true;
  ensureSummaryTimer();
}

function log(label: string, ms: number): void {
  collect(label, ms);
  if (STREAM_SPANS) {
    writeStderr(`[WRITE-PROFILE] ${label}: ${ms.toFixed(3)}ms\n`);
    return;
  }
  aggregate(label, ms);
}

/** Function overloads so sync callbacks keep sync return types. */
export function profileSpan<T>(label: string, fn: () => Promise<T>): Promise<T>;
export function profileSpan<T>(label: string, fn: () => T): T;
export function profileSpan<T>(label: string, fn: () => T | Promise<T>): T | Promise<T> {
  if (!PROFILE_WRITE_ENABLED) return fn();

  const t0 = performance.now();
  let result: T | Promise<T>;

  try {
    result = fn();
  } catch (err) {
    // Log synchronous failures accurately before re-throwing
    log(label, performance.now() - t0);
    throw err;
  }

  // Thenable path: keep the async flow untouched, log when it settles.
  if (
    result instanceof Promise ||
    (result && typeof (result as { then?: unknown }).then === "function")
  ) {
    return (result as Promise<T>).finally(() => {
      log(label, performance.now() - t0);
    });
  }

  // Synchronous path: log immediately and return the value directly —
  // never wrap a sync result in a Promise (would break sync callers).
  log(label, performance.now() - t0);
  return result;
}

/** Start a span; call the returned end function to close it. */
export function profileMark(label: string): () => void {
  if (!PROFILE_WRITE_ENABLED) return () => {};
  const t0 = performance.now();
  return () => log(label, performance.now() - t0);
}

/** Flush the current aggregate snapshot immediately (tests / shutdown). */
export function flushProfileSummary(): void {
  if (!PROFILE_WRITE_ENABLED || STREAM_SPANS) return;
  flushSummary();
}
