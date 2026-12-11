/**
 * @file src/plugins/ab-testing/metrics.ts
 * @description Bounded per-arm operational metrics for automatic guardrails.
 *
 * The assign path records an outcome and duration per (experiment, variant). A
 * sweep compares each non-control arm against the control and pauses on a
 * breach. The store is bounded — fixed-size ring buffers per arm and a capped
 * arm count — so a long-lived process cannot grow without limit. There is no
 * timer; evaluation is traffic-driven, which keeps an idle site at zero cost.
 *
 * Features:
 * - O(1) recording with a ring buffer of durations per arm
 * - Nearest-rank p95 from the retained sample window
 * - Bounded memory (oldest arm evicted past `MAX_ARMS`)
 */

export interface ArmMetrics {
  errors: number;
  requests: number;
  p95Ms: number;
}

interface ArmState {
  errors: number;
  requests: number;
  durations: number[];
  cursor: number;
}

const MAX_SAMPLES_PER_ARM = 512;
const MAX_ARMS = 2048;

function percentile95(durations: readonly number[]): number {
  if (durations.length === 0) return 0;
  const sorted = [...durations].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, index)];
}

export class GuardrailMetrics {
  private readonly arms = new Map<string, ArmState>();

  private key(experimentId: string, variantId: string): string {
    return `${experimentId}::${variantId}`;
  }

  record(experimentId: string, variantId: string, durationMs: number, errored: boolean): void {
    const key = this.key(experimentId, variantId);
    let arm = this.arms.get(key);
    if (!arm) {
      if (this.arms.size >= MAX_ARMS) {
        const oldest = this.arms.keys().next().value;
        if (oldest !== undefined) this.arms.delete(oldest);
      }
      arm = { errors: 0, requests: 0, durations: [], cursor: 0 };
      this.arms.set(key, arm);
    }
    arm.requests += 1;
    if (errored) arm.errors += 1;
    const value = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    if (arm.durations.length < MAX_SAMPLES_PER_ARM) {
      arm.durations.push(value);
    } else {
      arm.durations[arm.cursor] = value;
      arm.cursor = (arm.cursor + 1) % MAX_SAMPLES_PER_ARM;
    }
  }

  snapshot(experimentId: string, variantId: string): ArmMetrics {
    const arm = this.arms.get(this.key(experimentId, variantId));
    if (!arm) return { errors: 0, requests: 0, p95Ms: 0 };
    return { errors: arm.errors, requests: arm.requests, p95Ms: percentile95(arm.durations) };
  }

  clearExperiment(experimentId: string): void {
    const prefix = `${experimentId}::`;
    for (const key of this.arms.keys()) {
      if (key.startsWith(prefix)) this.arms.delete(key);
    }
  }

  reset(): void {
    this.arms.clear();
  }
}

/** Process-wide metrics store shared by the assign path and the sweep. */
export const guardrailMetrics = new GuardrailMetrics();
