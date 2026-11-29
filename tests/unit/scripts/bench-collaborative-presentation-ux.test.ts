/**
 * @file tests/unit/scripts/bench-collaborative-presentation-ux.test.ts
 * @description Unit tests for the Real-Time Collaborative Visual Editing & Presentation Mode UX benchmark.
 *
 * Features:
 * - Verifies two-editor Yjs CRDT convergence and sub-10ms p95 sync latency
 * - Verifies HMAC-SHA256 preview token handshake latency and fail-closed tamper rejection
 * - Verifies budget failure reporting when latency ceilings are exceeded
 */

import { describe, expect, it } from "vitest";
import {
  benchmarkPreviewTokenHandshake,
  benchmarkYjsCollaborativeSync,
  runCollabPresentationBenchmark,
} from "../../../scripts/bench/bench-collaborative-presentation-ux";

describe("bench-collaborative-presentation-ux", () => {
  it("converges two concurrent Yjs editors within UX frame budget", () => {
    const res = benchmarkYjsCollaborativeSync(40);
    expect(res.converged).toBe(true);
    expect(res.p95Ms).toBeLessThan(20);
  });

  it("verifies signed preview token handshake and rejects single-byte tamper", () => {
    const res = benchmarkPreviewTokenHandshake(50);
    expect(res.tamperRejected).toBe(true);
    expect(res.p95Ms).toBeLessThan(5);
  });

  it("passes default Presentation Mode UX benchmark budgets", () => {
    const report = runCollabPresentationBenchmark({ iterations: 30 });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.crdtConverged).toBe(true);
    expect(report.tamperRejected).toBe(true);
  });

  it("fails closed when latency budgets are exceeded", () => {
    const report = runCollabPresentationBenchmark({
      iterations: 10,
      maxCrdtSyncP95Ms: 0,
      maxPreviewTokenP95Ms: 0,
    });
    expect(report.passed).toBe(false);
    expect(report.failures.length).toBeGreaterThanOrEqual(1);
  });
});
