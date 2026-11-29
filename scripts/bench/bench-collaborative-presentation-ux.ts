/**
 * @file scripts/bench/bench-collaborative-presentation-ux.ts
 * @description Executable UX benchmark for Real-Time Collaborative Visual Editing
 * and Presentation Mode (Yjs CRDT edit convergence + signed Live Preview token latency).
 *
 * Features:
 * - Measures two-editor Yjs CRDT concurrent edit + delta sync p95 latency and exact convergence
 * - Measures HMAC-SHA256 Live Preview token mint + timing-safe validation p95 latency
 * - Enforces 2027 Presentation Mode UX budgets (p95 CRDT sync < 10ms, preview token < 2ms, 0 divergence)
 * - Exports pure evaluation helpers for deterministic unit testing and CI telemetry
 */

import * as Y from "yjs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

export interface CollabPresentationBenchOptions {
  iterations?: number;
  maxCrdtSyncP95Ms?: number;
  maxPreviewTokenP95Ms?: number;
}

export interface CollabPresentationBenchReport {
  iterations: number;
  crdtSyncP50Ms: number;
  crdtSyncP95Ms: number;
  crdtConverged: boolean;
  previewTokenP50Ms: number;
  previewTokenP95Ms: number;
  tamperRejected: boolean;
  passed: boolean;
  failures: string[];
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(3));
}

/**
 * Benchmarks two concurrent Yjs editors applying visual-block mutations and
 * syncing deltas back and forth, verifying byte-identical CRDT convergence.
 */
export function benchmarkYjsCollaborativeSync(iterations = 100): {
  p50Ms: number;
  p95Ms: number;
  converged: boolean;
} {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const titleA = docA.getText("heroHeading");
  const titleB = docB.getText("heroHeading");
  const blocksA = docA.getArray<string>("blocks");
  const blocksB = docB.getArray<string>("blocks");

  const samples: number[] = [];

  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    docA.transact(() => {
      titleA.insert(titleA.length, i === 0 ? "SveltyCMS" : ".");
      blocksA.push([`block-a-${i}`]);
    });
    docB.transact(() => {
      blocksB.push([`block-b-${i}`]);
    });

    const updateA = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    const updateB = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
    Y.applyUpdate(docB, updateA);
    Y.applyUpdate(docA, updateB);
    samples.push(performance.now() - t0);
  }

  samples.sort((a, b) => a - b);
  const converged =
    titleA.toString() === titleB.toString() &&
    JSON.stringify(blocksA.toArray()) === JSON.stringify(blocksB.toArray());

  docA.destroy();
  docB.destroy();

  return {
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    converged,
  };
}

/**
 * Benchmarks Presentation Mode signed preview token mint + timing-safe HMAC-SHA256
 * verification, plus fail-closed single-character tamper rejection.
 */
export function benchmarkPreviewTokenHandshake(iterations = 200): {
  p50Ms: number;
  p95Ms: number;
  tamperRejected: boolean;
} {
  const secret = "bench-preview-secret-0123456789abcdef";
  const samples: number[] = [];
  let lastToken = "";

  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const payload = JSON.stringify({
      sub: "editor-1",
      entryId: `entry-${i}`,
      tenantId: "default",
      exp: Date.now() + 300_000,
      aud: "127.0.0.1",
    });
    const sig = createHmac("sha256", secret).update(payload).digest("hex");
    const token = Buffer.from(`${payload}.${sig}`).toString("base64url");
    lastToken = token;

    const decoded = Buffer.from(token, "base64url").toString();
    const sep = decoded.lastIndexOf(".");
    const pJson = decoded.slice(0, sep);
    const provided = decoded.slice(sep + 1);
    const expected = createHmac("sha256", secret).update(pJson).digest("hex");
    const ok =
      provided.length === expected.length &&
      timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
    if (!ok) {
      throw new Error("Preview token verification unexpectedly failed");
    }
    samples.push(performance.now() - t0);
  }

  // Tamper check
  const decoded = Buffer.from(lastToken, "base64url").toString();
  const sep = decoded.lastIndexOf(".");
  const pJson = decoded.slice(0, sep);
  const sig = decoded.slice(sep + 1);
  const tamperedSig = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
  const expected = createHmac("sha256", secret).update(pJson).digest("hex");
  const tamperRejected = !timingSafeEqual(
    Buffer.from(tamperedSig, "hex"),
    Buffer.from(expected, "hex"),
  );

  samples.sort((a, b) => a - b);
  return {
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    tamperRejected,
  };
}

export function runCollabPresentationBenchmark(
  options: CollabPresentationBenchOptions = {},
): CollabPresentationBenchReport {
  const iterations = options.iterations ?? 100;
  const maxCrdtSyncP95Ms = options.maxCrdtSyncP95Ms ?? 10;
  const maxPreviewTokenP95Ms = options.maxPreviewTokenP95Ms ?? 2;

  const crdt = benchmarkYjsCollaborativeSync(iterations);
  const preview = benchmarkPreviewTokenHandshake(iterations);

  const failures: string[] = [];
  if (!crdt.converged) {
    failures.push("Yjs collaborative documents failed to converge identically");
  }
  if (crdt.p95Ms > maxCrdtSyncP95Ms) {
    failures.push(`Yjs CRDT sync p95 (${crdt.p95Ms}ms) exceeded ${maxCrdtSyncP95Ms}ms budget`);
  }
  if (!preview.tamperRejected) {
    failures.push("Tampered preview token was not rejected fail-closed");
  }
  if (preview.p95Ms > maxPreviewTokenP95Ms) {
    failures.push(
      `Preview token handshake p95 (${preview.p95Ms}ms) exceeded ${maxPreviewTokenP95Ms}ms budget`,
    );
  }

  return {
    iterations,
    crdtSyncP50Ms: crdt.p50Ms,
    crdtSyncP95Ms: crdt.p95Ms,
    crdtConverged: crdt.converged,
    previewTokenP50Ms: preview.p50Ms,
    previewTokenP95Ms: preview.p95Ms,
    tamperRejected: preview.tamperRejected,
    passed: failures.length === 0,
    failures,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const report = runCollabPresentationBenchmark();
  console.log(
    `[bench:collab-ux] ${report.passed ? "PASS" : "FAIL"} (${report.iterations} iterations)`,
  );
  console.log(
    `  Yjs CRDT 2-editor sync:   p50=${report.crdtSyncP50Ms}ms  p95=${report.crdtSyncP95Ms}ms  converged=${report.crdtConverged}`,
  );
  console.log(
    `  Preview token handshake:  p50=${report.previewTokenP50Ms}ms  p95=${report.previewTokenP95Ms}ms  tamperRejected=${report.tamperRejected}`,
  );
  if (!report.passed) {
    for (const f of report.failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}
