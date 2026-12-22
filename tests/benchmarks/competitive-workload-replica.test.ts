/**
 * @file tests/benchmarks/competitive-workload-replica.test.ts
 * @description Competitive workload replica — same protocol as the external harness.
 * @summary Seq + concurrent (8 workers), harness iteration counts, median of N rounds.
 *
 * ### Features:
 * - Sequential and concurrent phases (harness `run.mjs` contract)
 * - Same 10 workloads, same mixed cycle (6 read / 2 write / 2 GraphQL)
 * - listLarge limit 100, harness workload order (writes before GraphQL)
 * - CSRF cookie + Origin + X-CSRF-Token (production auth)
 * - Low-overhead stream draining (`res.arrayBuffer()`) and pre-encoded URL paths
 * - Deterministic dataset size: purges the collection before the seed burst, so
 *   a run measures exactly its advertised `BENCH_DOCS` (not a week of leftovers)
 * - Opt-in mixed-cycle per-op attribution (`BENCH_MIX_BREAKDOWN=1`)
 * - Full try...finally process lifecycle guard
 * - Opt-in concurrency sweep (`SWEEP_CONCURRENCY=1,4,16,32`) for the read lanes
 */

import fs from "node:fs";
import path from "node:path";
import {
  test,
  runBenchmark,
  exportResult,
  setupBenchmarkServer,
  stabilize,
  exportMetric,
  printTruthTable,
  printSummaryTable,
  getDbType,
  benchmarkAuthHeaders,
  purgeBenchmarkCollection,
} from "./modules/benchmark-utils";
import "../unit/bun-preload.ts";
import { logger } from "@utils/logger";
import { seedHttpCollectionBurst } from "./modules/seed-burst";
import { probeRouteIdentity, probeServerTime } from "./modules/route-identity";
import { generateUUID } from "@utils/native-utils";

const ITERATIONS: Record<string, number> = {
  findById: 500,
  findByIdRandom: 500,
  listFilterSort: 200,
  listLarge: 200,
  listPlain: 200,
  listPopulated: 200,
  listPopulatedLarge: 150,
  findMissing: 200,
  create: 300,
  update: 300,
  graphql: 200,
  mixed: 200,
};

const WARMUP = 50;
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY) || 8;
// Protocol parity with the external harness (run.mjs): adaptive rounds with a
// MEDIAN point estimate. BENCH_ROUNDS=N forces a fixed round count (CI smoke).
const FIXED_ROUNDS = Number(process.env.BENCH_ROUNDS) || 0;
const MIN_ROUNDS = Math.max(1, Number(process.env.BENCH_MIN_ROUNDS) || 3);
const MAX_ROUNDS = Math.max(MIN_ROUNDS, Number(process.env.BENCH_MAX_ROUNDS) || 7);
const COV_STOP = Number(process.env.BENCH_COV_STOP) || 4;
const ROUND_LIMIT = FIXED_ROUNDS > 0 ? FIXED_ROUNDS : MAX_ROUNDS;
// Opt-in steady-state soak (write-neutral daily mix) — BENCH_SOAK_SECONDS=60.
const SOAK_SECONDS = Number(process.env.BENCH_SOAK_SECONDS) || 0;
// Opt-in mixed-cycle attribution: per-operation client timings (avg/p95/share).
// The server phase table labels samples by the op each handler runs, so mixed
// cost is otherwise indistinguishable from the standalone lanes it reuses.
const MIX_BREAKDOWN = process.env.BENCH_MIX_BREAKDOWN === "1";
const DEEP_WARMUP = Number(process.env.BENCH_DEEP_WARMUP || 250);
const DEEP_WARMUP_WRITES = Number(process.env.BENCH_DEEP_WARMUP_WRITES || 150);
const SEED_COUNT = Number(process.env.BENCH_DOCS) || 500;
// 🔭 Opt-in projected-update lane (see the `update` workload): a
// comma-separated list of PHYSICAL fields whose RETURNING read-back is
// pruned (BENCH_UPDATE_FIELDS=_id,count,updatedAt).
const UPDATE_FIELDS = (process.env.BENCH_UPDATE_FIELDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
// Opt-in concurrency sweep (external harness conSweep lane): re-measures the
// findById + listLarge read lanes at each worker count after the normal
// phases. Unset by default — zero impact on the standard run.
const SWEEP_CONCURRENCY = (process.env.SWEEP_CONCURRENCY || "")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0);
const SWEEP_ITERS = Number(process.env.SWEEP_ITERS) || 2000;

const gcSync = async () => {
  const bunGc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc;
  if (typeof bunGc === "function") bunGc(true);
  else if (typeof globalThis.gc === "function") globalThis.gc();
  return new Promise((r) => setTimeout(r, 200));
};

const MIX_CYCLE = [
  "findByIdRandom",
  "listFilterSort",
  "findByIdRandom",
  "create",
  "findByIdRandom",
  "update",
  "listLarge",
  "findByIdRandom",
  "graphql",
  "graphql",
] as const;

// Write-neutral soak mix (harness `mixed-stable`): same 6/2/2 shape, but the
// create is patched onto an existing row so the dataset size stays constant.
const MIX_STABLE_CYCLE = MIX_CYCLE.map((op) => (op === "create" ? "update" : op));

interface PhaseBucket {
  dur: number[];
  phases: Record<string, number[]>;
}

const workloadPhaseBuckets: Record<string, PhaseBucket> = {};

const COLLECT_SRV_SPLITS =
  process.env.SVELTY_SRV_SPLIT === "1" ||
  process.env.SVELTY_SRV_DUR === "1" ||
  process.env.BENCH_PHASE_SPLIT === "1";

const BASELINE_PATH = path.resolve(
  process.cwd(),
  "tests/benchmarks/results/baselines/competitive-replica-baseline.json",
);

interface WorkloadBaselineEntry {
  rps: number;
  avgMs: number;
  p95Ms: number;
}

interface SoakBaselineEntry {
  avgRps: number;
  minRps: number;
  maxRps: number;
  spreadPct: number;
  instabilityPct: number;
}

interface ReplicaBaselineRecord {
  recordedAt: string;
  source?: string;
  workloads: Record<string, WorkloadBaselineEntry>;
  soak?: SoakBaselineEntry;
}

function formatSignedPct(val: number): string {
  const prefix = val >= 0 ? "+" : "";
  return `${prefix}${val.toFixed(1)}%`;
}

function recordSplitSample(label: string, res: Response): void {
  if (!COLLECT_SRV_SPLITS) return;
  const durStr = res.headers.get("x-srv-dur");
  const splitHeader = res.headers.get("x-srv-split");
  if (!durStr && !splitHeader) return;

  let bucket = workloadPhaseBuckets[label];
  if (!bucket) {
    bucket = { dur: [], phases: {} };
    workloadPhaseBuckets[label] = bucket;
  }
  if (bucket.dur.length >= 200) return;

  if (durStr) {
    const dur = parseFloat(durStr);
    if (Number.isFinite(dur)) bucket.dur.push(dur);
  }
  if (splitHeader) {
    for (const part of splitHeader.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const key = part.slice(0, eq);
      const val = parseFloat(part.slice(eq + 1));
      if (Number.isFinite(val)) {
        (bucket.phases[key] ??= []).push(val);
      }
    }
  }
}

function printMixedBreakdown(samples: Record<string, number[]>): void {
  const entries = Object.entries(samples).filter(([, vals]) => vals.length > 0);
  if (entries.length === 0) return;

  const pct = (sorted: number[], p: number) => {
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return lo === hi ? sorted[lo] : sorted[lo] * (1 - (idx - lo)) + sorted[hi] * (idx - lo);
  };
  const rows = entries.map(([op, vals]) => {
    const sorted = [...vals].sort((a, b) => a - b);
    const sum = vals.reduce((a, b) => a + b, 0);
    return { op, n: vals.length, sum, avg: sum / vals.length, p95: pct(sorted, 95) };
  });
  const total = rows.reduce((a, r) => a + r.sum, 0) || 1;
  rows.sort((a, b) => b.sum - a.sum);

  console.log("\n=== MIXED CYCLE — CLIENT-SIDE OP ATTRIBUTION ===");
  console.log(
    `${"op".padEnd(16)} ${"samples".padStart(8)} ${"avg".padStart(9)} ${"p95".padStart(9)} ${"share".padStart(7)}`,
  );
  for (const r of rows) {
    console.log(
      `${r.op.padEnd(16)} ${String(r.n).padStart(8)} ${(r.avg.toFixed(2) + "ms").padStart(9)} ${(r.p95.toFixed(2) + "ms").padStart(9)} ${((r.sum / total) * 100).toFixed(0).padStart(6)}%`,
    );
  }
  console.log("");
}

function printPhaseBreakdownTable(buckets: Record<string, PhaseBucket>): void {
  const percentile = (arr: number[], p: number) => {
    if (!arr || arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return lo === hi ? sorted[lo] : sorted[lo] * (1 - (idx - lo)) + sorted[hi] * (idx - lo);
  };
  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  const activeEntries = Object.entries(buckets).filter(
    ([, b]) => b.dur.length > 0 || Object.keys(b.phases).length > 0,
  );
  if (activeEntries.length === 0) return;

  console.log("\n" + "=".repeat(108));
  console.log(
    "  ⚡ SERVER-SIDE PHASE DECOMPOSITION & BOTTLENECK ANALYSIS (x-srv-split / x-srv-dur)",
  );
  console.log("=".repeat(108));
  console.log(
    `${"workload".padEnd(16)} ${"samples".padStart(8)} ${"srv-p50".padStart(9)} ${"srv-avg".padStart(9)} ${"srv-p95".padStart(9)}   ${"dominant bottleneck & phase breakdown".padEnd(46)}`,
  );
  console.log("-".repeat(108));

  for (const [name, b] of activeEntries) {
    const srvP50 = percentile(b.dur, 50).toFixed(2);
    const srvAvg = avg(b.dur).toFixed(2);
    const srvP95 = percentile(b.dur, 95).toFixed(2);

    let dominantPhase = "";
    let dominantAvg = 0;
    const phaseList: string[] = [];
    for (const [phase, vals] of Object.entries(b.phases)) {
      const a = avg(vals);
      if (a > dominantAvg && phase !== "persist" && phase !== "serve") {
        dominantAvg = a;
        dominantPhase = phase;
      }
      phaseList.push(`${phase}=${a.toFixed(2)}ms`);
    }

    const dominantPct =
      avg(b.dur) > 0 && dominantAvg > 0
        ? ` (${((dominantAvg / avg(b.dur)) * 100).toFixed(0)}%)`
        : "";
    const breakdown = dominantPhase
      ? `${dominantPhase}${dominantPct} [${phaseList.join(", ")}]`
      : `[${phaseList.join(", ")}]`;

    console.log(
      `${name.padEnd(16)} ${String(b.dur.length || Object.values(b.phases)[0]?.length || 0).padStart(8)} ${(srvP50 + "ms").padStart(9)} ${(srvAvg + "ms").padStart(9)} ${(srvP95 + "ms").padStart(9)}   ${breakdown}`,
    );
  }
  console.log("=".repeat(108) + "\n");
}

function seedArticlePayload(i: number, runId: string) {
  return {
    title: `Scaling headless CMS for enterprise — Part ${i}`,
    slug: `bench-article-${runId}-${i}`,
    status: i % 3 === 0 ? "draft" : "published",
    count: i * 10,
    views: i * 10,
    publishDate: "2026-01-01T00:00:00.000Z",
    tags: ["benchmark", "cms"],
    seo: { title: `SEO Part ${i}`, description: `Scaling CMS Part ${i}` },
    content: `# Article ${i}\n\nLorem ipsum dolor sit amet, consectetur adipiscing elit. `.repeat(
      12,
    ),
  };
}

test("Competitive 11-Workload Replica Benchmark", async () => {
  let stopServer: (() => Promise<void>) | null = null;
  const createdIds: string[] = [];

  try {
    logger.info(
      `🚀 Competitive replica: ${CONCURRENCY}c, up to ${ROUND_LIMIT} round(s), seq+con...`,
    );

    if (process.env.BENCH_PHASE_SPLIT === "1") {
      process.env.SVELTY_SRV_SPLIT = process.env.SVELTY_SRV_SPLIT || "1";
      process.env.SVELTY_SRV_DUR = process.env.SVELTY_SRV_DUR || "1";
    }
    process.env.SVELTY_NO_HEAP_CAP = process.env.SVELTY_NO_HEAP_CAP || "1";

    const serverInfo = await setupBenchmarkServer();
    stopServer = serverInfo.stop;
    const baseUrl = serverInfo.baseUrl;

    const headers: Record<string, string> = {
      ...benchmarkAuthHeaders(),
      "content-type": "application/json",
      "x-test-security": "true",
      connection: "keep-alive",
      // A/B knob: Node's fetch sends `accept-encoding: gzip, deflate, br` by
      // default. `BENCH_ACCEPT_ENCODING=identity` isolates the server's
      // compression cost from the DB/JSON path.
      ...(process.env.BENCH_ACCEPT_ENCODING
        ? { "accept-encoding": process.env.BENCH_ACCEPT_ENCODING }
        : {}),
    };

    const dbType = getDbType();
    const runId = generateUUID().slice(0, 8);

    // ── PRE-COMPUTED URLS & STATIC PAYLOADS ──────────────────────────────
    const gqlBody = JSON.stringify({
      query:
        "query MegaMenu($limit: Int) { BenchmarkStable(pagination: { limit: $limit }) { _id title slug status views count } }",
      variables: { limit: 10 },
    });
    const filterQuery = encodeURIComponent(JSON.stringify({ status: "published" }));
    const listFilterUrl = `${baseUrl}/api/collections/BenchmarkStable?limit=20&filter=${filterQuery}&sort=-views`;
    const listLargeUrl = `${baseUrl}/api/collections/BenchmarkStable?limit=100&filter=${filterQuery}&sort=-views`;
    // Matches external workloads.mjs listPlain: limit=10&sort=-views (REST counterpart to GraphQL limit: 10)
    const listPlainUrl = `${baseUrl}/api/collections/BenchmarkStable?limit=10&sort=-views`;
    const listPopulatedUrl = `${baseUrl}/api/collections/benchmark_posts?limit=20&sort=-views&populate=author&depth=1&fields=*,author.*`;
    const listPopulatedLargeUrl = `${baseUrl}/api/collections/benchmark_posts?limit=100&sort=-views&populate=author&depth=1&fields=*,author.*`;
    const collectionUrl = `${baseUrl}/api/collections/BenchmarkStable`;
    const preferFullWrite =
      process.env.BENCH_PREFER_FULL === "1" || process.env.BENCH_WRITE_READBACK === "1";
    // Valid UUIDv7 format that is guaranteed absent from the seeded pool so
    // findMissing exercises the full DB B-tree index miss (matching workloads.mjs).
    const MISSING_ID = "ffffffff-ffff-7fff-bfff-ffffffffffff";
    const missingUrl = `${baseUrl}/api/collections/BenchmarkStable/${MISSING_ID}`;

    // ── DETERMINISTIC DATASET SIZE ──────────────────────────────────────
    // Every invocation seeds SEED_COUNT rows and the create lane adds more.
    // Without a purge the table grows by ~1.5k rows per run (measured: 5.8M
    // rows after a week of local runs), and `mixed` — the only lane that reads
    // uncached lists after writes — measures a different dataset every time.
    // Reset first so the advertised size is the measured size.
    await purgeBenchmarkCollection("BenchmarkStable");

    // ── HIGH-THROUGHPUT PRE-SEEDING ──────────────────────────────────────
    // Timed and exported as its own row: dataset setup is a large share of
    // harness wall time, so it gets a trend series instead of being invisible
    // between two phases (`chunkSize: 1` reproduces the per-item create lane).
    logger.info(`  → Pre-seeding ${SEED_COUNT} records (${CONCURRENCY} workers)...`);
    const seedStart = performance.now();
    await seedHttpCollectionBurst({
      url: collectionUrl,
      headers,
      count: SEED_COUNT,
      concurrency: CONCURRENCY,
      payloadAt: (i) => seedArticlePayload(i, runId),
      existing: createdIds,
      chunkSize: Number(process.env.BENCH_SEED_CHUNK_SIZE) || undefined,
    });
    const seedMs = performance.now() - seedStart;
    const seedRps = createdIds.length / Math.max(seedMs / 1000, 0.001);
    logger.info(
      `  ✅ Pre-seeded ${createdIds.length}/${SEED_COUNT} records in ${(seedMs / 1000).toFixed(1)}s (${Math.round(seedRps)} docs/s).`,
    );

    const stableId = createdIds[0] || "20000000-0000-7000-8000-000000000001";
    const idCount = createdIds.length || 1;
    // 🔎 FILTER/CONTRACT GUARD: the list URL filters `status=published`, and the
    // wire plane admits that filter. The lane used to read the clamp only from
    // the `status=` query param, so a privileged caller got an UNFILTERED wire
    // body (drafts included) while the request said published. Assert the
    // contract once, before the timed lanes, so the bug cannot come back.
    {
      const probeRes = await fetch(listLargeUrl, { headers });
      if (!probeRes.ok) throw new Error(`Filter probe HTTP ${probeRes.status}`);
      const probeBody = (await probeRes.json()) as { data?: Array<{ status?: string }> };
      const leaked = (probeBody.data ?? []).filter(
        (row) => row.status !== "published" && row.status !== "publish",
      );
      if (leaked.length > 0) {
        throw new Error(
          `List filter status=published leaked ${leaked.length} non-published row(s): ${JSON.stringify(
            leaked.slice(0, 3),
          )}`,
        );
      }

      // 🔎 REST ↔ GRAPHQL & 404 CONTRACT GUARD (pre-lane, zero in-loop cost):
      // Verify GraphQL query returns valid BenchmarkStable rows with no errors
      // and that missing-ID lookup returns 404 before timed lanes begin.
      const [gqlProbeRes, missingProbeRes] = await Promise.all([
        fetch(`${baseUrl}/api/graphql`, { method: "POST", headers, body: gqlBody }),
        fetch(missingUrl, { headers }),
      ]);
      if (!gqlProbeRes.ok) throw new Error(`GraphQL probe HTTP ${gqlProbeRes.status}`);
      const gqlProbeJson = (await gqlProbeRes.json()) as {
        errors?: unknown[];
        data?: { BenchmarkStable?: Array<Record<string, unknown>> };
      };
      if (gqlProbeJson.errors?.length) {
        throw new Error(`GraphQL probe returned errors: ${JSON.stringify(gqlProbeJson.errors)}`);
      }
      if (!Array.isArray(gqlProbeJson.data?.BenchmarkStable)) {
        throw new Error(`GraphQL probe missing data.BenchmarkStable array`);
      }
      if (missingProbeRes.status !== 404) {
        if (!missingProbeRes.ok) {
          throw new Error(`Missing-ID probe failed with HTTP ${missingProbeRes.status}`);
        }
        const missingJson = (await missingProbeRes.json()) as { data?: unknown };
        if (missingJson.data !== null) {
          throw new Error(
            `Missing-ID probe expected null data on HTTP 200, got ${JSON.stringify(missingJson)}`,
          );
        }
      }
    }
    // Pool excluding createdIds[0] (stableId) so update never invalidates or
    // contends with findById on the hot row (matching workloads.mjs:144-150).
    const updatePoolLen = Math.max(1, idCount - 1);

    // 🔭 PROJECTION VERIFICATION: a projected PATCH must return exactly the
    // requested physical columns — blob fields (title/slug/content live in
    // `data`) prove the RETURNING was NOT pruned (silent fallback guard).
    if (UPDATE_FIELDS.length > 0) {
      const probeRes = await fetch(
        `${collectionUrl}/${stableId}?fields=${UPDATE_FIELDS.join(",")}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ count: 777 }),
        },
      );
      if (!probeRes.ok) throw new Error(`Projection probe HTTP ${probeRes.status}`);
      const probeBody = (await probeRes.json()) as { data?: Record<string, unknown> };
      const probeDoc = (probeBody?.data ?? probeBody) as Record<string, unknown>;
      for (const f of UPDATE_FIELDS) {
        if (!(f in probeDoc)) {
          throw new Error(`Projection missing requested field "${f}": ${JSON.stringify(probeDoc)}`);
        }
      }
      if ("title" in probeDoc || "content" in probeDoc) {
        throw new Error(
          `Projection returned blob fields — RETURNING was not pruned: ${JSON.stringify(probeDoc)}`,
        );
      }
      logger.info(`  🔭 Projection verified: response keys = ${Object.keys(probeDoc).join(", ")}`);
    }

    // ── WORKLOAD HANDLERS (Minimal In-Loop Overhead) ──────────────────────
    // Separate cursors per workload (matching external workloads.mjs mixedIdx /
    // createSeq / updateTarget): sharing one `cursor` between `mixed` and
    // `create` caused `create` inside `mixed` to double-increment the cycle
    // index and skip `MIX_CYCLE[4]` (`findByIdRandom`) on every 10-op cycle.
    let createCursor = 0;
    let mixedCursor = 0;
    let mixedStableCursor = 0;
    let updateCursor = 0;
    let randomCursor = 0;

    // Read lanes discard the body; reading compressed wire bytes (Bun's
    // `decompress: false`, ~4 KB zstd vs ~127 KB inflated JSON) keeps the
    // harness client's JS-heap GC pauses out of server latency. The server
    // still serializes and compresses the full response. `decompress: false`
    // also suppresses Bun's implicit Accept-Encoding, so set it explicitly.
    const wireFetch = (url: string, init: RequestInit = {}) => {
      const initHeaders = (init.headers ?? headers) as Record<string, string>;
      return fetch(url, {
        ...init,
        headers: {
          "accept-encoding": process.env.BENCH_ACCEPT_ENCODING || "gzip, deflate, br, zstd",
          ...initHeaders,
        },
        decompress: false,
      } as RequestInit);
    };

    const findById = async () => {
      const res = await wireFetch(`${collectionUrl}/${stableId}`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("findById", res);
      await res.arrayBuffer();
    };

    const findByIdRandom = async () => {
      const targetId = createdIds[randomCursor++ % idCount] || stableId;
      const res = await wireFetch(`${collectionUrl}/${targetId}`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("findByIdRandom", res);
      await res.arrayBuffer();
    };

    const listPlain = async () => {
      const res = await wireFetch(listPlainUrl, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("listPlain", res);
      await res.arrayBuffer();
    };

    const listPopulated = async () => {
      const res = await wireFetch(listPopulatedUrl, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("listPopulated", res);
      await res.arrayBuffer();
    };

    const listPopulatedLarge = async () => {
      const res = await wireFetch(listPopulatedLargeUrl, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("listPopulatedLarge", res);
      await res.arrayBuffer();
    };

    const listFilterSort = async () => {
      const res = await wireFetch(listFilterUrl, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("listFilterSort", res);
      await res.arrayBuffer();
    };

    const listLarge = async () => {
      const res = await wireFetch(listLargeUrl, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("listLarge", res);
      await res.arrayBuffer();
    };

    const findMissing = async () => {
      const res = await wireFetch(missingUrl, { headers });
      if (res.status !== 404 && !res.ok) throw new Error(`Unexpected HTTP ${res.status}`);
      recordSplitSample("findMissing", res);
      await res.arrayBuffer();
    };

    const graphql = async () => {
      const res = await fetch(`${baseUrl}/api/graphql`, { method: "POST", headers, body: gqlBody });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("graphql", res);
      const body = (await res.json()) as { data?: { BenchmarkStable?: unknown[] } };
      if (!body?.data?.BenchmarkStable?.length) {
        throw new Error(`GraphQL returned 0 rows: ${JSON.stringify(body)}`);
      }
    };

    const create = async () => {
      const seq = createCursor++;
      const payload = JSON.stringify({
        _id: generateUUID(),
        title: "Benchmark create workload",
        slug: `bench-create-${runId}-${seq}`,
        status: "draft",
        count: 0,
        views: 0,
        publishDate: "2026-01-01T00:00:00.000Z",
        tags: ["benchmark"],
        seo: { title: "Bench create", description: "created by workload" },
        content: "Created by the comparative benchmark harness.",
      });
      const res = await fetch(collectionUrl, {
        method: "POST",
        headers: preferFullWrite ? { ...headers, prefer: "return=representation" } : headers,
        body: payload,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
      }
      recordSplitSample("create", res);
      await res.arrayBuffer();
    };

    const update = async () => {
      const step = ++updateCursor;
      const targetIdx = 1 + (step % updatePoolLen);
      const targetId = createdIds[targetIdx] || stableId;
      // Matches external workloads.mjs: single-field `{ views }` increment from
      // the seeded row's base value so every PATCH writes a real value change.
      const payload = JSON.stringify(
        UPDATE_FIELDS.length > 0
          ? { count: step, views: targetIdx * 10 + step }
          : { views: targetIdx * 10 + step },
      );
      // 🔭 PROJECTED-UPDATE LANE: BENCH_UPDATE_FIELDS=_id,count,updatedAt
      // measures the `?fields=` RETURNING-pruning fast path — full
      // representation headers with the read-back limited to the requested
      // physical columns (the `data` blob is never re-read/de-TOASTed).
      const projected = UPDATE_FIELDS.length > 0;
      const url = `${collectionUrl}/${targetId}${projected ? `?fields=${UPDATE_FIELDS.join(",")}` : ""}`;
      const res = await fetch(url, {
        method: "PATCH",
        // RFC 7240: minimal is now the API default, so the default lane already
        // measures the ack path. BENCH_PREFER_FULL=1 or BENCH_WRITE_READBACK=1
        // sends an explicit `return=representation` to match a full-document
        // competitor row in the same session.
        headers:
          preferFullWrite || projected ? { ...headers, prefer: "return=representation" } : headers,
        body: payload,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      recordSplitSample("update", res);
      await res.arrayBuffer();
    };

    const handlers: Record<string, () => Promise<void>> = {
      findById,
      findByIdRandom,
      listPlain,
      listPopulated,
      listPopulatedLarge,
      listFilterSort,
      listLarge,
      findMissing,
      graphql,
      create,
      update,
    };

    /** Per-op mixed-cycle timings, only populated when `BENCH_MIX_BREAKDOWN=1`. */
    const mixSamples: Record<string, number[]> = {};

    const mixed = async () => {
      const op = MIX_CYCLE[mixedCursor++ % MIX_CYCLE.length];
      if (MIX_BREAKDOWN) {
        const t0 = performance.now();
        await handlers[op]();
        (mixSamples[op] ??= []).push(performance.now() - t0);
        return;
      }
      await handlers[op]();
    };
    handlers.mixed = mixed;

    // Write-neutral soak mix (harness `mixed-stable`) — dataset size held constant.
    const mixedStable = async () => {
      const op = MIX_STABLE_CYCLE[mixedStableCursor++ % MIX_STABLE_CYCLE.length];
      await handlers[op]();
    };
    handlers.mixedStable = mixedStable;

    // Same order as the external harness (run.mjs WORKLOADS): writes before
    // GraphQL so the measured GraphQL list root reflects the post-write state.
    const workloads = [
      { shortLabel: "findById", fn: findById },
      { shortLabel: "findByIdRandom", fn: findByIdRandom },
      { shortLabel: "listFilterSort", fn: listFilterSort },
      { shortLabel: "listLarge", fn: listLarge },
      { shortLabel: "listPlain", fn: listPlain },
      { shortLabel: "listPopulated", fn: listPopulated },
      { shortLabel: "listPopulatedLarge", fn: listPopulatedLarge },
      { shortLabel: "findMissing", fn: findMissing },
      { shortLabel: "create", fn: create },
      { shortLabel: "update", fn: update },
      { shortLabel: "graphql", fn: graphql },
      { shortLabel: "mixed", fn: mixed },
    ];

    // ── PHASE 1: COLD EXECUTION (0 Warmup) ───────────────────────────────
    logger.info(`\n❄️  [PHASE 1] Measuring COLD throughput...`);
    const coldResults: any[] = [];
    for (const w of workloads) {
      const iters = Math.min(ITERATIONS[w.shortLabel] || 100, 100);
      const seq = await runBenchmark({
        name: `${w.shortLabel} (Cold Sequential)`,
        warmupIterations: 0,
        iterations: iters,
        concurrency: 1,
        onIteration: w.fn,
      });
      const con = await runBenchmark({
        name: `${w.shortLabel} (Cold Concurrent ${CONCURRENCY}c)`,
        warmupIterations: 0,
        iterations: iters,
        concurrency: CONCURRENCY,
        onIteration: w.fn,
      });
      coldResults.push({ ...seq, shortLabel: `${w.shortLabel}.cold.seq` });
      coldResults.push({ ...con, shortLabel: `${w.shortLabel}.cold` });
    }

    // ── PHASE 2: DEEP JIT WARMUP ─────────────────────────────────────────
    if (DEEP_WARMUP + DEEP_WARMUP_WRITES > 0) {
      logger.info(
        `\n🔥 [PHASE 2] Deep JIT warmup: ${DEEP_WARMUP} reads + ${DEEP_WARMUP_WRITES} writes...`,
      );
      const readOps = [
        findById,
        findByIdRandom,
        listPlain,
        listPopulated,
        listFilterSort,
        findMissing,
        graphql,
      ];
      let rIdx = 0;
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          while (rIdx++ < DEEP_WARMUP) {
            try {
              await readOps[rIdx % readOps.length]();
            } catch {}
          }
        }),
      );
      let wIdx = 0;
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          while (wIdx++ < DEEP_WARMUP_WRITES) {
            try {
              await (wIdx % 2 === 0 ? create() : update());
            } catch {}
          }
        }),
      );
    }

    // ── PHASE 3: WARM EXECUTION (Steady-State JIT-Warmed) ──────────────────
    // Harness protocol parity (run.mjs): per-workload WARMUP → round 1 runs
    // immediately; gcSync() + 200ms cooldown ONLY between rounds (never before
    // a workload), so a server-side idle GC lands in the cooldown and the next
    // round measures the WARM steady state. Adaptive rounds: at least
    // MIN_ROUNDS, stop when CoV(con RPS) < COV_STOP, cap MAX_ROUNDS; the
    // MEDIAN round is the point estimate. BENCH_ROUNDS=N forces a fixed count.
    logger.info(
      `\n🚀 [PHASE 3] Measuring WARM steady-state (up to ${ROUND_LIMIT} rounds, ${WARMUP} warmup)...`,
    );
    const warmResults: any[] = [];

    const covPct = (vals: number[]) => {
      const v = vals.filter((x) => Number.isFinite(x) && x > 0);
      if (v.length < 2) return 0;
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      if (mean === 0) return 0;
      const variance = v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length;
      return +((Math.sqrt(variance) / mean) * 100).toFixed(2);
    };

    const pickMedianRound = (rounds: { seq: any; con: any }[]) => {
      if (rounds.length === 1) return rounds[0];
      const sorted = [...rounds].sort((a, b) => b.con.rps - a.con.rps || a.seq.avgMs - b.seq.avgMs);
      return sorted[Math.floor(sorted.length / 2)];
    };

    // One-time settle after the deep-warmup burst (memory snapshot + Windows
    // file-handle jitter), then the harness protocol runs workloads back-to-back.
    await stabilize();

    for (const w of workloads) {
      const iters = ITERATIONS[w.shortLabel] || 100;
      const rounds: { seq: any; con: any }[] = [];

      for (let r = 0; r < ROUND_LIMIT; r++) {
        const seq = await runBenchmark({
          name: `${w.shortLabel} (Warm Sequential)`,
          warmupIterations: r === 0 ? WARMUP : 0,
          iterations: iters,
          concurrency: 1,
          onIteration: w.fn,
        });
        const con = await runBenchmark({
          name: `${w.shortLabel} (Warm Concurrent ${CONCURRENCY}c)`,
          // Warm the concurrent path too: the sequential warmup above only ever
          // opens one HTTP connection, so an un-warmed concurrent stage measured
          // connection/pool cold-start as server tail on listLarge.
          warmupIterations: r === 0 ? WARMUP : 0,
          warmupConcurrency: CONCURRENCY,
          iterations: iters,
          concurrency: CONCURRENCY,
          onIteration: w.fn,
        });
        rounds.push({ seq, con });

        // Noise-adaptive stop (harness protocol): at least MIN_ROUNDS, then
        // stop once the round-to-round spread of concurrent RPS is < COV_STOP.
        if (FIXED_ROUNDS === 0) {
          const covCon = covPct(rounds.map((x) => x.con.rps));
          if (rounds.length >= MIN_ROUNDS && covCon < COV_STOP) break;
          // gcSync only BETWEEN rounds — the final measured round runs as-is.
          if (rounds.length < ROUND_LIMIT) await gcSync();
        }
      }

      const chosen = pickMedianRound(rounds);
      chosen.seq.layer = "HTTP";
      chosen.con.layer = "HTTP";
      warmResults.push({ ...chosen.seq, shortLabel: `${w.shortLabel}.seq` });
      warmResults.push({ ...chosen.con, shortLabel: w.shortLabel });
      exportResult(chosen.seq);
      exportResult(chosen.con);
      logger.info(
        `  ⚡ ${w.shortLabel.padEnd(14)} seq ${chosen.seq.avgMs}ms p95 ${chosen.seq.p95Ms}ms ${chosen.seq.rps} RPS | con ${chosen.con.avgMs}ms p95 ${chosen.con.p95Ms}ms ${chosen.con.rps} RPS (median of ${rounds.length}, CoV ${covPct(rounds.map((x) => x.con.rps))}%)`,
      );
    }

    // ── PHASE 4 (opt-in): STEADY-STATE SOAK ──────────────────────────────
    // Write-neutral daily mix at 8 workers; a flat line means stable, any slope
    // is a real time-based leak (GC, pool, WAL). BENCH_SOAK_SECONDS=60 enables.
    let soakSummary: SoakBaselineEntry | undefined;
    if (SOAK_SECONDS > 0) {
      logger.info(`\n⏱️  [PHASE 4] Steady-state soak (${SOAK_SECONDS}s, write-neutral mix)...`);
      const t0 = Date.now();
      const stop = { flag: false };
      const counter = { n: 0 };
      // Fire-and-forget workers (NOT awaited yet): the sampling loop must run
      // concurrently with them. Awaiting this array first would deadlock — the
      // workers only exit once stop.flag is set after sampling completes.
      const workers = Array.from({ length: CONCURRENCY }, async () => {
        while (!stop.flag) {
          try {
            await mixedStable();
            counter.n++;
          } catch {}
        }
      });
      const buckets: string[] = [];
      const rpsSeries: number[] = [];
      let lastT = t0;
      let lastN = 0;
      while (Date.now() - t0 < SOAK_SECONDS * 1000) {
        await new Promise((r) => setTimeout(r, 1000));
        const now = Date.now();
        const n = counter.n;
        const rps = (n - lastN) / Math.max((now - lastT) / 1000, 0.001);
        rpsSeries.push(rps);
        buckets.push(`${((now - t0) / 1000).toFixed(1)}s:${rps.toFixed(0)}`);
        lastT = now;
        lastN = n;
      }
      stop.flag = true;
      await Promise.all(workers);
      const totalSec = (Date.now() - t0) / 1000;
      const avgRps = counter.n / totalSec;
      // Exclude the first 20% warmup buckets when computing steady-state
      // instability and (p95 - p5) / p50 spread (matching external run.mjs).
      const warmupDrop =
        rpsSeries.length >= 5 ? Math.max(1, Math.floor(rpsSeries.length * 0.2)) : 0;
      const steadySeries = rpsSeries.slice(warmupDrop);
      const sortedSteady = [...steadySeries].sort((a, b) => a - b);
      const minRps = sortedSteady.length ? sortedSteady[0] : 0;
      const maxRps = sortedSteady.length ? sortedSteady[sortedSteady.length - 1] : 0;
      const quantile = (arr: number[], q: number) => {
        if (arr.length === 0) return 0;
        const idx = Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))));
        return arr[idx];
      };
      const p5Rps = quantile(sortedSteady, 0.05);
      const p50Rps = quantile(sortedSteady, 0.5);
      const p95Rps = quantile(sortedSteady, 0.95);
      const spreadPct = p50Rps > 0 ? ((p95Rps - p5Rps) / p50Rps) * 100 : 0;
      const instability = maxRps > 0 ? ((maxRps - minRps) / maxRps) * 100 : 0;
      soakSummary = {
        avgRps: +avgRps.toFixed(1),
        minRps: +minRps.toFixed(1),
        maxRps: +maxRps.toFixed(1),
        spreadPct: +spreadPct.toFixed(1),
        instabilityPct: +instability.toFixed(1),
      };
      logger.info(
        `  → soak: ${counter.n} reqs, avg ${avgRps.toFixed(1)} RPS, min ${minRps.toFixed(1)}, max ${maxRps.toFixed(1)}, (p95-p5)/p50 ${spreadPct.toFixed(1)}%, instability ${instability.toFixed(1)}%`,
      );
      logger.info(`  → buckets: ${buckets.join(" ")}`);
      exportMetric("competitive.soak.avg_rps", +avgRps.toFixed(1), "req/s");
      exportMetric("competitive.soak.min_rps", +minRps.toFixed(1), "req/s");
      exportMetric("competitive.soak.max_rps", +maxRps.toFixed(1), "req/s");
      exportMetric("competitive.soak.spread_p95_p5_pct", +spreadPct.toFixed(1), "%");
      exportMetric("competitive.soak.instability_pct", +instability.toFixed(1), "%");

      // Stability guard (opt-in): a wildly swinging throughput is a leak / GC /
      // contention signal, not just noise.
      const instabilityMax = Number(process.env.BENCH_SOAK_INSTABILITY_MAX) || 0;
      if (instabilityMax > 0 && spreadPct > instabilityMax) {
        throw new Error(
          `Soak spread ${spreadPct.toFixed(1)}% exceeds BENCH_SOAK_INSTABILITY_MAX=${instabilityMax}% (min ${minRps.toFixed(1)}, max ${maxRps.toFixed(1)} RPS)`,
        );
      }
    }

    // ── PHASE 5 (opt-in): CONCURRENCY SWEEP (SWEEP_CONCURRENCY=1,4,16,32) ──
    // Harness conSweep lane: the findById + listLarge read workloads re-run at
    // each worker count with a fixed iteration budget, exposing the scaling
    // curve and its contention knee. Skipped entirely when the env is unset,
    // so the default run path is unchanged.
    if (SWEEP_CONCURRENCY.length > 0) {
      logger.info(
        `\n🧪 [PHASE 5] Concurrency sweep: ${SWEEP_CONCURRENCY.join(",")}c × ${SWEEP_ITERS} iters...`,
      );
      const sweepWorkloads = (process.env.SWEEP_WORKLOADS || "findById,listLarge,create")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const sweepRows: Array<{ label: string; concurrency: number; rps: number }> = [];
      for (const w of workloads) {
        if (!sweepWorkloads.includes(w.shortLabel)) continue;
        for (const c of SWEEP_CONCURRENCY) {
          const res = await runBenchmark({
            name: `${w.shortLabel} (Sweep ${c}c)`,
            warmupIterations: 0,
            iterations: SWEEP_ITERS,
            concurrency: c,
            onIteration: w.fn,
          });
          sweepRows.push({ label: w.shortLabel, concurrency: c, rps: res.rps });
          exportResult(res);
          exportMetric(`competitive.sweep.${w.shortLabel}.c${c}.rps`, res.rps, "req/s");
          logger.info(
            `  → ${w.shortLabel} @ ${c}c: ${res.rps.toLocaleString()} RPS | avg ${res.avgMs}ms p95 ${res.p95Ms}ms p99 ${res.p99Ms}ms`,
          );
        }
      }
      console.log(`\n=== CONCURRENCY SWEEP — RPS (${SWEEP_ITERS} iters/step) ===`);
      console.log(`${"workload".padEnd(14)} ${"concurrency".padStart(11)} ${"rps".padStart(14)}`);
      for (const row of sweepRows) {
        console.log(
          `${row.label.padEnd(14)} ${String(row.concurrency).padStart(11)} ${Math.round(row.rps)
            .toLocaleString()
            .padStart(14)}`,
        );
      }
    }

    // ── REPORTING & EXPORT ───────────────────────────────────────────────
    if (MIX_BREAKDOWN) {
      printMixedBreakdown(mixSamples);
    }

    // 🏔️ SCALE BLIND SPOT: the default list order (`updatedAt desc, _id desc`)
    // is served by an index only on its tenant-less form once that index exists;
    // without it the plan is a seq scan + top-N sort whose cost grows with the
    // table. At 2k docs that is sub-millisecond and invisible, while at 100k it
    // is ~30–60ms — and `mixed` is the only lane that reads lists/GraphQL after
    // a write, so it is where the cost lands. The external 100k-doc harness
    // caught this; a small local run cannot.
    if (SEED_COUNT < 10_000) {
      logger.info(
        `ℹ Scale note: BENCH_DOCS=${SEED_COUNT} (< 10000) — default-order sort cost is sub-ms here. ` +
          `Use BENCH_DOCS=100000 to exercise the (updatedAt DESC, _id DESC) covering index in mixed.`,
      );
    }

    printTruthTable({
      title: `COMPETITIVE HARNESS REPLICA (${dbType.toUpperCase()} — ${createdIds.length} Docs, COLD vs WARM)`,
      subtitle: `Cold vs Warm Steady-State (${CONCURRENCY}c)`,
      results: [...coldResults, ...warmResults],
    });

    printPhaseBreakdownTable(workloadPhaseBuckets);

    // ── FAST-LANE EQUIVALENCE CHECK (needs SVELTY_FAST_LANE=1 + BENCH_VERIFY_RAW=1) ──
    // Same server, same session, same database: the only difference between the two
    // fetches is `x-raw-lane: off`, which forces the bridged path. Any status or body
    // difference is therefore a real divergence between the transports, not drift.
    if (process.env.BENCH_VERIFY_RAW === "1") {
      const verifyId = createdIds[0] || stableId;
      const probe = async (url: string, init: RequestInit = {}, raw = true) => {
        const res = await fetch(url, {
          ...init,
          headers: {
            // The harness's own auth headers — without them every probe is a 401 and
            // the check would "pass" while testing nothing.
            ...headers,
            ...(raw ? {} : { "x-fast-lane": "off" }),
            ...(init.headers as Record<string, string>),
          },
        });
        const body = init.method === "HEAD" ? "" : await res.text();
        return { status: res.status, body, etag: res.headers.get("etag") };
      };
      const cases: Array<{ name: string; url: string; init?: RequestInit }> = [
        { name: "point read", url: `${collectionUrl}/${verifyId}` },
        { name: "point read (missing id)", url: missingUrl },
        { name: "list plain", url: listPlainUrl },
        { name: "HEAD point read", url: `${collectionUrl}/${verifyId}`, init: { method: "HEAD" } },
      ];
      const mismatches: string[] = [];
      for (const c of cases) {
        const rawRes = await probe(c.url, c.init, true);
        const bridged = await probe(c.url, c.init, false);
        if (rawRes.status !== bridged.status) {
          mismatches.push(`${c.name}: status ${rawRes.status} vs ${bridged.status}`);
        } else if (rawRes.body !== bridged.body) {
          mismatches.push(`${c.name}: body ${rawRes.body.length} B vs ${bridged.body.length} B`);
        }
        console.log(
          `RAW-VERIFY ${c.name}: status ${rawRes.status}/${bridged.status} bytes ${rawRes.body.length}/${bridged.body.length} ${rawRes.body === bridged.body ? "identical" : "DIFFERS"}`,
        );
      }
      // Conditional request: the lane's If-None-Match → 304 path must survive the raw transport.
      const initial = await probe(`${collectionUrl}/${verifyId}`, {}, true);
      if (initial.etag) {
        const conditional = { headers: { "if-none-match": initial.etag } } as RequestInit;
        const raw304 = await probe(`${collectionUrl}/${verifyId}`, conditional, true);
        const bridged304 = await probe(`${collectionUrl}/${verifyId}`, conditional, false);
        if (raw304.status !== bridged304.status) {
          mismatches.push(`if-none-match: ${raw304.status} vs ${bridged304.status}`);
        }
        console.log(`RAW-VERIFY if-none-match: ${raw304.status}/${bridged304.status}`);
      }
      if (mismatches.length > 0) {
        throw new Error(`Raw-lane equivalence failed: ${mismatches.join("; ")}`);
      }
      console.log("RAW-VERIFY all cases identical between raw and bridged transports");
    }

    // ── ROUTE-CLASS IDENTITY MATRIX (BENCH_VERIFY_ROUTES=1) ──
    // Advisory, never fails the run: proves per class whether the bridged body is
    // byte-stable (the precondition for lane-serving it) and reports raw-vs-bridged
    // bytes for every class in the taxonomy. Classes are promoted to a strict gate
    // one at a time, with their own evidence.
    if (process.env.BENCH_VERIFY_ROUTES === "1") {
      const matrix = await probeRouteIdentity({
        baseUrl,
        headers,
        collectionUrl,
        entryId: createdIds[0] || stableId,
        urls: { missingUrl, listPlainUrl, listLargeUrl, listFilterUrl },
      });
      console.log(matrix.report);

      // The read-path acceptance gate: HOT vs COLD server time (needs the server to
      // run with SVELTY_SRV_DUR=1). Judged against COLD p50, never against RPS —
      // these lanes swing +-8-20% run to run, this split does not.
      if (createdIds.length > 1) {
        const hotUrl = `${collectionUrl}/${createdIds[0] || stableId}`;
        const split = await probeServerTime(headers, {
          hotUrl,
          coldUrls: createdIds.slice(1, 6).map((id) => `${collectionUrl}/${id}`),
        });
        console.log(split.report);
      }
    }

    const summaryMetrics = workloads.map((w) => {
      const cold = coldResults.find((r) => r.shortLabel === `${w.shortLabel}.cold`);
      const warm = warmResults.find((r) => r.shortLabel === w.shortLabel);
      const coldRps = cold ? cold.rps.toFixed(0) : "N/A";
      const warmRps = warm ? warm.rps.toFixed(0) : "N/A";
      const delta =
        cold && warm && cold.rps > 0
          ? `+${(((warm.rps - cold.rps) / cold.rps) * 100).toFixed(0)}%`
          : "-";

      return {
        key: `${w.shortLabel} (Cold → Warm)`,
        val: `${coldRps} → ${warmRps} (${delta})`,
        unit: "RPS",
      };
    });

    printSummaryTable(summaryMetrics, "Competitive Cold vs Warm");

    // Seed-phase row (own trend series): docs/s achieved while building the
    // dataset. Fail-loud guard because a silently degraded seed invalidates
    // every row in this file.
    const seedResult = {
      name: `Seed Burst (${createdIds.length} docs, HTTP)`,
      layer: "Ingestion",
      shortLabel: "Seed",
      avgMs: seedMs / Math.max(createdIds.length, 1),
      p95Ms: seedMs / Math.max(createdIds.length, 1),
      rps: seedRps,
      iterations: createdIds.length,
    };
    printTruthTable({
      title: "SVELTYCMS — SEED BURST (DATASET SETUP)",
      subtitle: `${createdIds.length} docs via ${collectionUrl}`,
      shortLabel: "Seed",
      results: [seedResult],
    });
    printSummaryTable(
      [
        { key: "Seeded Documents", val: createdIds.length.toLocaleString(), unit: "docs" },
        { key: "Seed Wall Time", val: (seedMs / 1000).toFixed(2), unit: "s" },
        { key: "Seed Throughput", val: Math.round(seedRps).toLocaleString(), unit: "docs/s" },
      ],
      "Seed Burst Summary",
    );
    exportMetric("competitive.seed.docs_per_s", Math.round(seedRps), "docs/s");
    exportMetric("competitive.seed.wall_ms", Math.round(seedMs), "ms");
    exportResult(seedResult);

    const metricKeys: Record<string, string> = {
      findById: "find_by_id",
      findByIdRandom: "find_by_id_random",
      listFilterSort: "list_filter_sort",
      listLarge: "list_large",
      listPlain: "list_plain",
      listPopulated: "list_populated",
      findMissing: "find_missing",
      create: "create",
      update: "update",
      graphql: "graphql",
      mixed: "mixed",
    };
    for (const [shortLabel, metricName] of Object.entries(metricKeys)) {
      const res = warmResults.find((r) => r.shortLabel === shortLabel);
      if (res) exportMetric(`competitive.${metricName}.rps`, res.rps, "req/s");
    }

    // ── BASELINE COMPARISON & % GAIN TABLE ──────────────────────────────
    const profileKey = `${dbType}:${SEED_COUNT}`;
    let baselines: Record<string, ReplicaBaselineRecord> = {};
    try {
      if (fs.existsSync(BASELINE_PATH)) {
        baselines = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as Record<
          string,
          ReplicaBaselineRecord
        >;
      }
    } catch {
      baselines = {};
    }

    const baseEntry = baselines[profileKey];
    const comparisonRows: Array<{
      name: string;
      baseRps: number;
      currRps: number;
      rpsGainPct: number;
      baseAvgMs?: number;
      currAvgMs?: number;
      latChangePct?: number;
    }> = [];

    if (baseEntry?.workloads) {
      console.log("\n" + "=".repeat(104));
      console.log(`  COMPETITIVE REPLICA — BASELINE vs CURRENT (% GAIN) [${profileKey}]`);
      console.log("=".repeat(104));
      console.log(
        `${"Workload".padEnd(20)} ${"Base RPS".padStart(10)} ${"Curr RPS".padStart(10)} ${"RPS Gain".padStart(10)} ${"Base Avg".padStart(10)} ${"Curr Avg".padStart(10)} ${"Lat Delta".padStart(10)} ${"Curr p95".padStart(10)}`,
      );
      console.log("-".repeat(104));

      for (const w of workloads) {
        const curr = warmResults.find((r) => r.shortLabel === w.shortLabel);
        const base = baseEntry.workloads[w.shortLabel];
        if (!curr || !base || base.rps <= 0) continue;
        const rpsGainPct = ((curr.rps - base.rps) / base.rps) * 100;
        const latChangePct = base.avgMs > 0 ? ((curr.avgMs - base.avgMs) / base.avgMs) * 100 : 0;
        comparisonRows.push({
          name: w.shortLabel,
          baseRps: base.rps,
          currRps: curr.rps,
          rpsGainPct: +rpsGainPct.toFixed(1),
          baseAvgMs: base.avgMs,
          currAvgMs: curr.avgMs,
          latChangePct: +latChangePct.toFixed(1),
        });
        const mKey = metricKeys[w.shortLabel];
        if (mKey) {
          exportMetric(`competitive.${mKey}.gain_pct`, +rpsGainPct.toFixed(1), "%");
        }
        console.log(
          `${w.shortLabel.padEnd(20)} ${Math.round(base.rps).toLocaleString().padStart(10)} ${Math.round(curr.rps).toLocaleString().padStart(10)} ${formatSignedPct(rpsGainPct).padStart(10)} ${(base.avgMs.toFixed(2) + "ms").padStart(10)} ${(curr.avgMs.toFixed(2) + "ms").padStart(10)} ${formatSignedPct(latChangePct).padStart(10)} ${(curr.p95Ms.toFixed(2) + "ms").padStart(10)}`,
        );
      }

      if (soakSummary && baseEntry.soak && baseEntry.soak.avgRps > 0) {
        const soakGainPct =
          ((soakSummary.avgRps - baseEntry.soak.avgRps) / baseEntry.soak.avgRps) * 100;
        comparisonRows.push({
          name: "soak.avgRps",
          baseRps: baseEntry.soak.avgRps,
          currRps: soakSummary.avgRps,
          rpsGainPct: +soakGainPct.toFixed(1),
        });
        exportMetric("competitive.soak.gain_pct", +soakGainPct.toFixed(1), "%");
        console.log(
          `${"soak.avgRps".padEnd(20)} ${Math.round(baseEntry.soak.avgRps).toLocaleString().padStart(10)} ${Math.round(soakSummary.avgRps).toLocaleString().padStart(10)} ${formatSignedPct(soakGainPct).padStart(10)} ${"-".padStart(10)} ${"-".padStart(10)} ${(baseEntry.soak.spreadPct + "%->" + soakSummary.spreadPct + "%").padStart(20)}`,
        );
      }
      console.log("=".repeat(104) + "\n");

      try {
        const outDir = path.resolve(process.cwd(), `tests/benchmarks/results/${dbType}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "competitive-replica-comparison.json"),
          JSON.stringify(
            {
              profileKey,
              measuredAt: new Date().toISOString(),
              baselineRecordedAt: baseEntry.recordedAt,
              rows: comparisonRows,
              ...(soakSummary ? { soak: soakSummary } : {}),
            },
            null,
            2,
          ) + "\n",
        );
      } catch {
        /* best-effort report export */
      }
    }

    if (process.env.BENCH_SAVE_BASELINE === "1" || !baseEntry) {
      const nextWorkloads: Record<string, WorkloadBaselineEntry> = {};
      for (const w of workloads) {
        const curr = warmResults.find((r) => r.shortLabel === w.shortLabel);
        if (curr) {
          nextWorkloads[w.shortLabel] = {
            rps: +curr.rps.toFixed(1),
            avgMs: +curr.avgMs.toFixed(3),
            p95Ms: +curr.p95Ms.toFixed(3),
          };
        }
      }
      baselines[profileKey] = {
        recordedAt: new Date().toISOString(),
        source: "competitive-workload-replica.test.ts",
        workloads: nextWorkloads,
        ...(soakSummary ? { soak: soakSummary } : baseEntry?.soak ? { soak: baseEntry.soak } : {}),
      };
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(baselines, null, 2) + "\n");
      logger.info(`📌 Saved competitive replica baseline for ${profileKey} → ${BASELINE_PATH}`);
    }

    for (const r of coldResults) {
      if (!String(r.shortLabel).endsWith(".seq")) {
        exportMetric(`competitive.cold.${r.shortLabel.replace(".cold", "")}.rps`, r.rps, "req/s");
      }
    }

    // Baseline regression guard (opt-in, used by .githooks/pre-push).
    // Fails when a workload's warm RPS drops more than BENCH_GUARD_MAX_DROP_PCT
    // below the machine-local baseline (gitignored, hardware specific). The
    // first run on a machine only records the baseline. Re-record after an
    // intentional change with BENCH_SAVE_BASELINE=1.
    const guardMaxDropPct = Number(process.env.BENCH_GUARD_MAX_DROP_PCT) || 0;
    if (guardMaxDropPct > 0 && baseEntry?.workloads) {
      const regressions = comparisonRows
        .filter((row) => row.rpsGainPct < -guardMaxDropPct)
        .map(
          (row) =>
            `${row.name}: ${Math.round(row.baseRps)} → ${Math.round(row.currRps)} RPS (${formatSignedPct(row.rpsGainPct)})`,
        );
      if (regressions.length > 0) {
        throw new Error(
          `Performance regression (> ${guardMaxDropPct}% RPS drop vs baseline ${baseEntry.recordedAt}):\n  ${regressions.join("\n  ")}`,
        );
      }
    }

    // Scale Guard Validation
    //
    // 🎯 CALIBRATION (2026-10-04): the denominator is listLarge (warm 8c) — the
    // heaviest DB-backed read lane, a large page query with full serialization
    // that cannot be served from the L1 read cache. Point reads (findById /
    // findByIdRandom) run at the HTTP+DB-floor ceiling (~8.8–9.5k RPS after the
    // read-path optimizations), which structurally caps any DB-bound write's
    // ratio at ~0.20 and would false-trip on a healthy stack. Measured healthy
    // floor against listLarge: create ≈ 0.31–0.40, update ≈ 0.27–0.40. The
    // original scale cliff this guard exists to catch was 0.03–0.05 (writes at
    // 400–600 RPS vs reads at ~13k) — a 0.25 threshold still trips that while
    // staying clear of the healthy floor. `BENCH_SCALE_MIN_WRITE_READ_RATIO`
    // overrides.
    if (process.env.BENCH_SCALE_GUARD === "1") {
      const dbRead = warmResults.find((r) => r.shortLabel === "listLarge");
      const createRes = warmResults.find((r) => r.shortLabel === "create");
      const updateRes = warmResults.find((r) => r.shortLabel === "update");
      const minRatio = Number(process.env.BENCH_SCALE_MIN_WRITE_READ_RATIO) || 0.25;

      if (dbRead && createRes && updateRes && dbRead.rps > 0) {
        const createRatio = createRes.rps / dbRead.rps;
        const updateRatio = updateRes.rps / dbRead.rps;
        if (createRatio < minRatio || updateRatio < minRatio) {
          throw new Error(
            `Scale-cliff regression: Write/Read ratio below ${minRatio} (create: ${createRatio.toFixed(2)}, update: ${updateRatio.toFixed(2)})`,
          );
        }
      }
    }
  } finally {
    if (stopServer) {
      await stopServer();
      stopServer = null;
    }
  }
}, 900_000);
