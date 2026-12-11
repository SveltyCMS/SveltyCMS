/**
 * @file src/plugins/ab-testing/stats.ts
 * @description Pure, dependency-free experimentation statistics for the A/B Testing plugin.
 *
 * Implements always-valid inference (a Beta(½,½) likelihood-ratio mixture
 * confidence sequence — the mixture SPRT family from Howard et al.), the
 * multinomial sequential sample-ratio-mismatch test, a fixed-horizon sample
 * size calculator, CUPED variance reduction, and sequential guardrail
 * decisions. No database, network, or framework imports: every function is
 * deterministic and unit-testable.
 *
 * Features:
 * - Always-valid confidence sequences (safe under repeated peeking)
 * - Simultaneous per-variant comparisons with a union bound over K arms
 * - Sequential SRM diagnostic (multinomial Dirichlet(½) mixture)
 * - Fleiss sample-size estimate (fixed-horizon planning only)
 * - CUPED theta / adjusted mean for variance reduction
 * - One-sided guardrail decisions (error-rate SPRT + p95 ratio)
 */

export interface VariantSample {
  id: string;
  /** Traffic weight in percent (used for SRM only). */
  weight: number;
  visitors: number;
  convertedVisitors: number;
}

export interface Interval {
  lower: number;
  upper: number;
}

export interface VariantComparison {
  id: string;
  /** Absolute conversion-rate difference vs the control. */
  difference: number | null;
  /** Simultaneous interval for the absolute difference. */
  differenceInterval: Interval | null;
  /** Relative lift vs the control (null when the baseline is 0). */
  relativeLift: number | null;
  /** True when the difference interval excludes zero. */
  significant: boolean;
}

export interface SequentialReport {
  control: string;
  alpha: number;
  /** Per-variant confidence sequences for the raw rate. */
  intervals: Record<string, Interval | null>;
  comparisons: VariantComparison[];
  /** Multinomial SRM p-value; null when it cannot be computed. */
  srmPValue: number | null;
  /** True when the SRM test is significant at alpha. */
  srmAlert: boolean;
}

// --- Gamma / Beta -----------------------------------------------------------

// Lanczos coefficients (g = 7, n = 9) — accurate to ~15 significant digits.
const LANCZOS_G = 7;
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const;

/** Natural log of the gamma function. */
export function logGamma(x: number): number {
  if (x < 0.5) {
    // Reflection formula keeps the Lanczos series in its valid range.
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let sum = LANCZOS[0];
  for (let i = 1; i < LANCZOS.length; i++) sum += LANCZOS[i] / (z + i);
  const t = z + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Natural log of the beta function B(a, b). */
export function logBeta(a: number, b: number): number {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

/** Natural log of the multivariate beta function (Dirichlet normalizer). */
export function logDirichlet(alphas: readonly number[]): number {
  let sumLogGamma = 0;
  let sum = 0;
  for (const a of alphas) {
    sumLogGamma += logGamma(a);
    sum += a;
  }
  return sumLogGamma - logGamma(sum);
}

// --- Wilson (exploratory only) ---------------------------------------------

/** Newcombe/Wilson score interval for a single proportion (exploratory). */
export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.959963984540054,
): Interval | null {
  if (total <= 0) return null;
  const p = successes / total;
  const zz = z * z;
  const d = 1 + zz / total;
  const center = (p + zz / (2 * total)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / total + zz / (4 * total * total))) / d;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}

// --- Always-valid confidence sequence --------------------------------------

/**
 * -log of the mixture likelihood ratio E(p) for `s` successes in `n` trials.
 * `E(p) < K/alpha` is the always-valid acceptance region (a supermartingale
 * under the candidate p; Ville's inequality).
 */
export function mixtureLogEvidence(p: number, successes: number, total: number): number {
  if (p <= 0 || p >= 1) return Number.POSITIVE_INFINITY;
  const s = successes;
  const n = total;
  const logPoint = (s === 0 ? 0 : s * Math.log(p)) + (n - s === 0 ? 0 : (n - s) * Math.log1p(-p));
  return logBeta(s + 0.5, n - s + 0.5) - logBeta(0.5, 0.5) - logPoint;
}

/** Bisection for the `E(p) = threshold` crossing on one side of the MLE. */
function solveBoundary(
  s: number,
  n: number,
  threshold: number,
  from: number,
  to: number,
  side: "lower" | "upper",
): number {
  let lo = from;
  let hi = to;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    const evidence = mixtureLogEvidence(mid, s, n);
    if (side === "lower") {
      // Evidence is Infinity at 0 and minimal at the MLE; the crossing is the
      // smallest p whose evidence sits below the threshold.
      if (evidence > threshold) lo = mid;
      else hi = mid;
    } else if (evidence > threshold) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return side === "lower" ? hi : lo;
}

/**
 * Time-uniform (always-valid) confidence sequence for a Bernoulli rate.
 *
 * Retains `{ p : E(p) < arms / alpha }`, an interval around the MLE. Returns
 * null without data. `arms` applies the union bound across simultaneously
 * monitored variants.
 */
export function confidenceSequence(
  successes: number,
  total: number,
  arms = 1,
  alpha = 0.05,
): Interval | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const s = Math.max(0, Math.min(total, successes));
  const threshold = Math.log(Math.max(1, arms) / alpha);
  const phat = s / total;

  // Degenerate all-success / all-failure samples: the sequence still spans to
  // the boundary, so clamp rather than search past it.
  if (s === 0) {
    const upper = solveBoundary(0, total, threshold, phat, 1, "upper");
    return { lower: 0, upper };
  }
  if (s === total) {
    const lower = solveBoundary(total, total, threshold, 0, phat, "lower");
    return { lower, upper: 1 };
  }
  if (mixtureLogEvidence(phat, s, total) >= threshold) {
    // Empty acceptance region (model inconsistency) — report the point.
    return { lower: phat, upper: phat };
  }
  const lower = solveBoundary(s, total, threshold, 0, phat, "lower");
  const upper = solveBoundary(s, total, threshold, phat, 1, "upper");
  return { lower, upper };
}

/**
 * Simultaneous per-variant comparisons against the first (control) sample.
 * A variant is significant when its difference interval excludes zero.
 */
export function sequentialComparison(
  samples: readonly VariantSample[],
  alpha = 0.05,
): { intervals: Record<string, Interval | null>; comparisons: VariantComparison[] } {
  const intervals: Record<string, Interval | null> = {};
  const arms = Math.max(1, samples.length);
  for (const sample of samples) {
    intervals[sample.id] = confidenceSequence(
      sample.convertedVisitors,
      sample.visitors,
      arms,
      alpha,
    );
  }
  const control = samples[0];
  const controlInterval = control ? intervals[control.id] : null;
  const comparisons: VariantComparison[] = [];
  for (const sample of samples) {
    const interval = intervals[sample.id];
    if (!control || sample.id === control.id || !controlInterval || !interval) {
      comparisons.push({
        id: sample.id,
        difference: null,
        differenceInterval: null,
        relativeLift: null,
        significant: false,
      });
      continue;
    }
    const controlRate = control.visitors > 0 ? control.convertedVisitors / control.visitors : null;
    const rate = sample.visitors > 0 ? sample.convertedVisitors / sample.visitors : null;
    const difference = rate !== null && controlRate !== null ? rate - controlRate : null;
    const differenceInterval = {
      lower: interval.lower - controlInterval.upper,
      upper: interval.upper - controlInterval.lower,
    };
    comparisons.push({
      id: sample.id,
      difference,
      differenceInterval,
      relativeLift: difference !== null && controlRate ? difference / controlRate : null,
      significant: differenceInterval.lower > 0 || differenceInterval.upper < 0,
    });
  }
  return { intervals, comparisons };
}

// --- Sample-ratio mismatch --------------------------------------------------

/**
 * Multinomial sequential SRM test. `E = B(n + ½) / (B(½) · Π wᵢ^nᵢ)`;
 * the p-value is `min(1, 1/E)`. Remains valid under continuous monitoring.
 */
export function srmPValue(counts: readonly number[], weights: readonly number[]): number | null {
  if (counts.length < 2 || counts.length !== weights.length) return null;
  const total = counts.reduce((sum, c) => sum + c, 0);
  if (total === 0) return 1;
  for (const count of counts) if (!Number.isFinite(count) || count < 0) return null;

  let logEvidence = logDirichlet(counts.map((c) => c + 0.5));
  logEvidence -= logDirichlet(weights.map(() => 0.5));
  for (let i = 0; i < counts.length; i++) {
    const weight = weights[i];
    const count = counts[i];
    if (weight <= 0) {
      if (count > 0) return 0; // traffic to a zero-weight arm is a mismatch
      continue;
    }
    logEvidence -= count * Math.log(weight);
  }
  return Math.max(0, Math.min(1, Math.exp(-logEvidence)));
}

// --- Full report ------------------------------------------------------------

export function summarizeSequential(
  samples: readonly VariantSample[],
  alpha = 0.05,
): SequentialReport | null {
  if (samples.length < 2) return null;
  const control = samples[0];
  const { intervals, comparisons } = sequentialComparison(samples, alpha);
  const srm = srmPValue(
    samples.map((s) => s.visitors),
    samples.map((s) => s.weight / 100),
  );
  return {
    control: control.id,
    alpha,
    intervals,
    comparisons,
    srmPValue: srm,
    srmAlert: srm !== null && srm <= alpha,
  };
}

// --- Sample size (fixed-horizon planning only) ------------------------------

export function normalQuantile(p: number): number {
  // Acklam's inverse-normal approximation.
  if (p <= 0 || p >= 1) throw new RangeError("normalQuantile expects 0 < p < 1");
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ] as const;
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ] as const;
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ] as const;
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ] as const;
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= phigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

/**
 * Fleiss normal-approximation **total** sample size for a two-arm fixed-horizon
 * test. `variantShare` is the fraction of traffic assigned to the variant
 * (0.5 = even split). Planning only — never a stopping rule for the
 * sequential report.
 */
export function sampleSizeTotal(
  baseline: number,
  target: number,
  alpha = 0.05,
  power = 0.8,
  variantShare = 0.5,
): number {
  if (!(baseline > 0 && baseline < 1) || !(target > 0 && target < 1) || baseline === target) {
    throw new RangeError("sampleSizeTotal expects 0 < baseline,target < 1 and baseline !== target");
  }
  const w = Math.min(0.99, Math.max(0.01, variantShare));
  const pooled = (1 - w) * baseline + w * target;
  const v0 = (pooled * (1 - pooled)) / (w * (1 - w));
  const v1 = (baseline * (1 - baseline)) / (1 - w) + (target * (1 - target)) / w;
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zPower = normalQuantile(power);
  const total = ((zAlpha * Math.sqrt(v0) + zPower * Math.sqrt(v1)) / (target - baseline)) ** 2;
  return Math.ceil(total);
}

/**
 * Per-arm sample size for the larger arm (−1 sample-size estimate). For an
 * even split this is `sampleSizeTotal / 2` (the value the planning calculator
 * shows); for an uneven split it is the larger arm's allocation.
 */
export function sampleSizePerArm(
  baseline: number,
  target: number,
  alpha = 0.05,
  power = 0.8,
  variantShare = 0.5,
): number {
  const w = Math.min(0.99, Math.max(0.01, variantShare));
  return Math.ceil(
    sampleSizeTotal(baseline, target, alpha, power, variantShare) * Math.max(w, 1 - w),
  );
}

// --- CUPED ------------------------------------------------------------------

export interface CupedPair {
  /** Pre-period covariate (e.g. sessions before the experiment). */
  pre: number;
  /** Post-period outcome (e.g. conversions or revenue). */
  post: number;
}

/** CUPED theta = Cov(pre, post) / Var(pre). */
export function cupedTheta(pairs: readonly CupedPair[]): number {
  if (pairs.length < 2) return 0;
  let meanPre = 0;
  let meanPost = 0;
  for (const { pre, post } of pairs) {
    meanPre += pre;
    meanPost += post;
  }
  meanPre /= pairs.length;
  meanPost /= pairs.length;
  let cov = 0;
  let variance = 0;
  for (const { pre, post } of pairs) {
    cov += (pre - meanPre) * (post - meanPost);
    variance += (pre - meanPre) ** 2;
  }
  return variance > 0 ? cov / variance : 0;
}

/** Mean of `post - theta * (pre - globalPreMean)` (CUPED-adjusted outcome). */
export function cupedAdjustedMean(
  pairs: readonly CupedPair[],
  theta: number,
  globalPreMean: number,
): number | null {
  if (pairs.length === 0) return null;
  let sum = 0;
  for (const { pre, post } of pairs) sum += post - theta * (pre - globalPreMean);
  return sum / pairs.length;
}

/** Sample variance (n-1) of the post outcome, for the variance-reduction test. */
export function postVariance(pairs: readonly CupedPair[]): number | null {
  if (pairs.length < 2) return null;
  const mean = pairs.reduce((sum, p) => sum + p.post, 0) / pairs.length;
  const ss = pairs.reduce((sum, p) => sum + (p.post - mean) ** 2, 0);
  return ss / (pairs.length - 1);
}

/** Sample variance of the CUPED-adjusted outcome. */
export function adjustedVariance(
  pairs: readonly CupedPair[],
  theta: number,
  globalPreMean: number,
): number | null {
  if (pairs.length < 2) return null;
  const adjusted = pairs.map((p) => p.post - theta * (p.pre - globalPreMean));
  const mean = adjusted.reduce((sum, v) => sum + v, 0) / adjusted.length;
  const ss = adjusted.reduce((sum, v) => sum + (v - mean) ** 2, 0);
  return ss / (adjusted.length - 1);
}

// --- Guardrails -------------------------------------------------------------

export interface GuardrailInput {
  control: { errors: number; requests: number; p95Ms: number };
  variant: { errors: number; requests: number; p95Ms: number };
  /** Variant p95 may be at most this multiple of the control p95. */
  latencyTolerance: number;
  /** Absolute error-rate gap over control that also triggers a pause. */
  errorDelta?: number;
  alpha?: number;
}

export interface GuardrailDecision {
  pause: boolean;
  reasons: string[];
}

/**
 * One-sided sequential guardrail decision. Pauses when the variant's error
 * rate is significantly HIGHER than the control (same always-valid machinery,
 * one monitored arm) or its p95 exceeds the tolerance multiple.
 */
export function guardrailDecision(input: GuardrailInput): GuardrailDecision {
  const { control, variant, latencyTolerance } = input;
  const alpha = input.alpha ?? 0.05;
  const reasons: string[] = [];

  if (control.requests > 0 && variant.requests > 0) {
    const controlUpper = confidenceSequence(control.errors, control.requests, 1, alpha)?.upper ?? 1;
    const variantRate = variant.errors / variant.requests;
    if (variantRate > controlUpper) {
      reasons.push(
        `error rate ${(variantRate * 100).toFixed(2)}% exceeds the control upper bound ${(controlUpper * 100).toFixed(2)}%`,
      );
    } else if (input.errorDelta !== undefined) {
      // Absolute gap catches a sustained small regression the confidence bound
      // alone may not flag at low volume.
      const gap = variantRate - control.errors / control.requests;
      if (gap > input.errorDelta) {
        reasons.push(
          `error rate is ${(gap * 100).toFixed(2)} points above control (> ${(input.errorDelta * 100).toFixed(2)})`,
        );
      }
    }
  }

  if (control.p95Ms > 0 && variant.p95Ms > control.p95Ms * latencyTolerance) {
    reasons.push(
      `p95 ${Math.round(variant.p95Ms)}ms exceeds ${latencyTolerance}× the control ${Math.round(control.p95Ms)}ms`,
    );
  }

  return { pause: reasons.length > 0, reasons };
}
