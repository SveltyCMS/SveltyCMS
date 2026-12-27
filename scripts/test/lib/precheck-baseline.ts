/**
 * @file scripts/test/lib/precheck-baseline.ts
 * @description Pure rolling-baseline policy for the pre-commit hot-path
 * performance pre-check (`tests/benchmarks/precheck-hot-path.test.ts`).
 *
 * The pre-check measures CPU-normalised op medians and previously compared
 * them against a single fixed snapshot, so one noisy run (machine load, thermal
 * drift) read as a code regression. This module keeps a rolling window of the
 * last {@link ROLLING_WINDOW_SIZE} samples per op and gates on the window median
 * instead of any single sample:
 * - a single slow outlier leaves the window median at the prior reference, so
 *   it is tolerated and recorded for history;
 * - a sustained slowdown moves the median past the reference threshold and
 *   fails; the failing sample is not folded back into the window so a real
 *   regression cannot re-baseline itself.
 *
 * Legacy `{ recordedAt, ops: { op: number } }` files are migrated transparently
 * by treating each scalar as a one-sample window. Malformed input returns `null`
 * so the caller re-seeds instead of crashing.
 *
 * ### Features:
 * - `parsePrecheckBaseline()` — JSON parse + legacy migration + malformed recovery
 * - `appendSample()` — capped rolling-window append (oldest → newest)
 * - `median()` — lower-median robust statistic (biases toward the faster sample)
 * - `evaluatePrecheck()` — seed / reset / evaluate decision with no filesystem I/O
 */

/** Samples kept per operation in the rolling baseline window. */
export const ROLLING_WINDOW_SIZE = 5;

/** Schema version written for rolling windows (legacy files have no `version`). */
export const BASELINE_VERSION = 2 as const;

/** Default regression threshold in percent; matches `PRECHECK_MAX_SLOWDOWN_PCT`. */
export const DEFAULT_MAX_SLOWDOWN_PCT = 30;

/** Machine-local rolling baseline persisted by the pre-check (v2 shape). */
export interface RollingPrecheckBaseline {
  version: typeof BASELINE_VERSION;
  recordedAt: string;
  /** Rolling window of recent normalised samples per op, oldest → newest. */
  ops: Record<string, number[]>;
}

/** Legacy single-snapshot shape (`ops` values are scalars). */
export interface LegacyPrecheckBaseline {
  recordedAt?: string;
  ops: Record<string, number>;
}

export type BaselineMode = "seeded" | "reset" | "evaluated";

/** One operation's outcome for a run. */
export interface OpEvaluation {
  name: string;
  /** Current run's normalised op cost. */
  current: number;
  /** Robust reference: lower median of the prior window (legacy = 1 sample). */
  reference: number;
  /** Robust statistic: lower median of the provisional window including current. */
  windowMedian: number;
  /** `windowMedian` relative to `reference`, in percent (negative = faster). */
  slowdownPct: number;
  regressed: boolean;
  /** False when a regressed sample was rejected instead of poisoning the window. */
  recorded: boolean;
  /** Samples in the persisted window after this evaluation. */
  samples: number;
}

export interface EvaluatePrecheckOptions {
  isoTimestamp: string;
  maxSlowdownPct?: number;
  windowSize?: number;
  /** `PRECHECK_SAVE_BASELINE=1`: discard the window and seed from this run. */
  saveBaseline?: boolean;
}

export interface EvaluatePrecheckResult {
  mode: BaselineMode;
  /** Baseline to write back to disk (always the rolling v2 shape). */
  baseline: RollingPrecheckBaseline;
  evaluations: OpEvaluation[];
  regressions: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSample(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Lower median: for an even sample count returns the smaller middle value.
 * The gate only rejects slowdowns, so biasing the statistic toward the faster
 * half keeps a single spike from tripping the threshold.
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) {
    throw new RangeError("precheck-baseline: median of empty sample set");
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/** Appends a sample and keeps only the most recent `windowSize` entries. */
export function appendSample(
  window: readonly number[],
  sample: number,
  windowSize: number = ROLLING_WINDOW_SIZE,
): number[] {
  if (!isValidSample(sample)) {
    throw new RangeError(`precheck-baseline: invalid sample ${String(sample)}`);
  }
  const size = Math.max(1, Math.floor(windowSize));
  const next = [...window, sample];
  return next.length > size ? next.slice(next.length - size) : next;
}

/** Accepts a legacy scalar or a rolling number array; drops invalid entries. */
function parseWindow(entry: unknown): number[] | null {
  if (isValidSample(entry)) return [entry];
  if (!Array.isArray(entry)) return null;
  const samples = entry.filter((value): value is number => isValidSample(value));
  return samples.length > 0 ? samples : null;
}

/**
 * Normalises a parsed JSON value into the rolling v2 shape. Legacy scalar ops
 * become one-sample windows; unknown versions and empty/invalid shapes return
 * `null` so the caller re-seeds.
 */
export function normalizePrecheckBaseline(value: unknown): RollingPrecheckBaseline | null {
  if (!isRecord(value)) return null;
  if (value.version !== undefined && value.version !== BASELINE_VERSION) return null;
  const opsRaw = value.ops;
  if (!isRecord(opsRaw)) return null;

  const ops: Record<string, number[]> = {};
  for (const [name, entry] of Object.entries(opsRaw)) {
    const window = parseWindow(entry);
    if (window) ops[name] = window;
  }
  if (Object.keys(ops).length === 0) return null;

  const recordedAt = typeof value.recordedAt === "string" ? value.recordedAt : "";
  return { version: BASELINE_VERSION, recordedAt, ops };
}

/** Parses the baseline file; malformed JSON or shape returns `null`. */
export function parsePrecheckBaseline(raw: string): RollingPrecheckBaseline | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // catch-allow: a corrupt baseline is recovered by re-seeding on this run
    return null;
  }
  return normalizePrecheckBaseline(parsed);
}

function seedBaseline(
  measured: ReadonlyArray<readonly [string, number]>,
  isoTimestamp: string,
): RollingPrecheckBaseline {
  const ops: Record<string, number[]> = {};
  for (const [name, value] of measured) ops[name] = [value];
  return { version: BASELINE_VERSION, recordedAt: isoTimestamp, ops };
}

/**
 * Evaluates one pre-check run against the stored rolling baseline.
 *
 * - `baseline === null` → `seeded` (first run; current run becomes the window)
 * - `saveBaseline === true` → `reset` (discard history; current run only)
 * - otherwise → `evaluated`, with per-op outcomes and regression messages.
 *
 * Decision: compare the provisional window median (prior window + current,
 * capped) against the prior window median. A single slow outlier does not move
 * a full window's median; a sustained slowdown does. Regressed samples are not
 * persisted so the next run still compares against the healthy window.
 */
export function evaluatePrecheck(
  baseline: RollingPrecheckBaseline | null,
  current: Readonly<Record<string, number>>,
  options: EvaluatePrecheckOptions,
): EvaluatePrecheckResult {
  const windowSize = Math.max(1, Math.floor(options.windowSize ?? ROLLING_WINDOW_SIZE));
  const maxSlowdownPct = options.maxSlowdownPct ?? DEFAULT_MAX_SLOWDOWN_PCT;
  const saveBaseline = options.saveBaseline === true;
  const measured = Object.entries(current);

  for (const [name, value] of measured) {
    if (!isValidSample(value)) {
      throw new RangeError(
        `precheck-baseline: invalid current sample for ${name}: ${String(value)}`,
      );
    }
  }

  if (baseline === null || saveBaseline) {
    return {
      mode: saveBaseline ? "reset" : "seeded",
      baseline: seedBaseline(measured, options.isoTimestamp),
      evaluations: [],
      regressions: [],
    };
  }

  const ops: Record<string, number[]> = {};
  for (const [name, window] of Object.entries(baseline.ops)) {
    const capped = window.filter(isValidSample).slice(-windowSize);
    if (capped.length > 0) ops[name] = capped;
  }

  const evaluations: OpEvaluation[] = [];
  for (const [name, value] of measured) {
    const prior = (baseline.ops[name] ?? []).filter(isValidSample).slice(-windowSize);

    if (prior.length === 0) {
      ops[name] = [value];
      evaluations.push({
        name,
        current: value,
        reference: value,
        windowMedian: value,
        slowdownPct: 0,
        regressed: false,
        recorded: true,
        samples: 1,
      });
      continue;
    }

    const reference = median(prior);
    const provisional = appendSample(prior, value, windowSize);
    const windowMedian = median(provisional);
    const slowdownPct = ((windowMedian - reference) / reference) * 100;
    const regressed = slowdownPct > maxSlowdownPct;
    const recorded = !regressed;
    const persisted = recorded ? provisional : prior;
    ops[name] = persisted;

    evaluations.push({
      name,
      current: value,
      reference,
      windowMedian,
      slowdownPct,
      regressed,
      recorded,
      samples: persisted.length,
    });
  }

  const priorRecordedAt = baseline.recordedAt || "unknown";
  const regressions = evaluations
    .filter((evaluation) => evaluation.regressed)
    .map(
      (evaluation) =>
        `${evaluation.name}: +${evaluation.slowdownPct.toFixed(1)}% over rolling median ` +
        `${evaluation.reference.toFixed(6)} (window median ${evaluation.windowMedian.toFixed(6)}, ` +
        `current ${evaluation.current.toFixed(6)}, baseline ${priorRecordedAt})`,
    );

  return {
    mode: "evaluated",
    baseline: { version: BASELINE_VERSION, recordedAt: options.isoTimestamp, ops },
    evaluations,
    regressions,
  };
}
