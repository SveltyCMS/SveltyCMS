/**
 * @file scripts/benchmark-matrix/raw-db-ceiling.ts
 * @description
 * Raw database engine ceiling probe — measures the maximum RPS each database
 * engine can physically sustain on this machine using ONLY the native driver,
 * bypassing the entire CMS stack (adapter, cache, auth, HTTP).
 *
 * The purpose is to stop guessing how much headroom remains: the ratio
 * `CMS HTTP RPS ÷ raw engine RPS` is the total middleware + adapter tax.
 * Because that ratio mixes domains (in-process driver vs HTTP), each engine
 * ALSO runs a RAW HTTP FLOOR: the same ops behind bare node:http + JSON
 * framing. `CMS RPS ÷ raw HTTP floor RPS` is the honest middleware tax.
 *
 * ### Scale comparison (1 vs 100,000 rows)
 * A 1-row table lives in the root page / L1 cache; a 100k-row table has real
 * index depth, page misses, and ORDER BY temp B-tree costs. Every op runs at
 * both scales so latency growth is visible, not guessed.
 *
 * ### Single-entry ops (mirror the concurrent board):
 * - findById   — PK lookup, pseudo-random id (real page distribution)
 * - findMissing — PK lookup returning nothing (negative-cache comparator)
 * - insert     — single-row create with a ~300 B JSON payload
 * - update     — PK update (data + updatedAt), random row
 *
 * ### Many-entry ops:
 * - listPlain  — tenant+status filter, LIMIT 50, ORDER BY updatedAt DESC
 * - findMany50 — tenant+status filter, LIMIT 50, no sort (index-only shape)
 * - insertMany — one multi-row batch of 100 (single round trip)
 *
 * ### Concurrency: 1 and 8 workers (8c matches the api-latency board).
 *
 * ### Engines: sqlite (bun:sqlite / node:sqlite), postgresql (postgres.js),
 * mariadb (mysql2), mongodb (top-level `mongodb` driver ^8.0.0; Node >= 22.24.0).
 * The `mongodb` import here is the raw driver package — the CMS MongoDB adapter
 * itself runs through Mongoose 9.13.6 and its nested `mongodb ~7.9` driver.
 *
 * ### Usage:
 *   bun run scripts/benchmark-matrix/raw-db-ceiling.ts --db=sqlite
 *   bun run scripts/benchmark-matrix/raw-db-ceiling.ts --db=sqlite,postgresql,mariadb,mongodb
 *   bun run scripts/benchmark-matrix/raw-db-ceiling.ts --db=postgresql --scale=10000,1000000
 *   CMS_BOARD_JSON='{"update":310}' bun run scripts/benchmark-matrix/raw-db-ceiling.ts --db=postgresql
 *
 * ### Features:
 * - fixed-duration measurement (warmup 800 ms, measure 2500 ms per op/concurrency)
 * - prepared statements reused in the hot loop (matches adapter behavior)
 * - deterministic LCG pseudo-random row access (no Math.random)
 * - dedicated benchmark database per engine (never touches CMS data)
 * - per-scale truth table with avg latency + degradation ratio
 * - CMS-vs-ceiling column auto-refreshed from recorded benchmark results
 *   (tests/benchmarks/results/<db>/*.json, ≤30 days fresh; env override wins)
 */

import { performance } from "node:perf_hooks";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// MongoDB driver needs the V8 startupSnapshot stub under Bun (bson calls it at load).
import "@utils/v8-shim";

// ──────────────────────────────────────────────────────────────────────────
// Configuration
// ──────────────────────────────────────────────────────────────────────────

const WARMUP_MS = 800;
const MEASURE_MS = 2500;
const TENANT = "global";
const STATUS = "active";
const BATCH_SIZE = 100; // insertMany batch
/** Amortize performance.now() in the synchronous measurement loop (see runFixedDuration). */
const OPS_PER_TIME_CHECK = 32;
/**
 * Rows per multi-row INSERT while seeding (SQLite / PostgreSQL / MariaDB).
 * 500 × 7 = 3500 bind params — under MariaDB/PostgreSQL's 65535 limit and under
 * modern SQLite's 32766 (`SQLITE_MAX_VARIABLE_NUMBER`, bundled in Node 24 / Bun).
 */
const SEED_CHUNK = 500;

/** Realistic entry payload (~300 B JSON) — mirrors typical CMS entries. */
const PAYLOAD = JSON.stringify({
  title: "Raw ceiling entry",
  slug: "raw-ceiling-entry",
  excerpt: "Lorem ipsum dolor sit amet, consectetur adipiscing elit.",
  body: "Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.",
  tags: ["bench", "raw"],
  meta: { seo: "raw-ceiling", published: true, author: "probe" },
});

/** CMS HTTP board — concurrent 8c throughput (RPS) of the SAME operations the
 * probe measures, so the "% of ceil" column is honest. Source: external
 * cross-CMS harness, 2026-08-12 (SveltyCMS v0.0.7, real-auth, PostgreSQL).
 * Freshness: recorded benchmark results (tests/benchmarks/results/<db>/*.json)
 * automatically override these defaults per engine (≤ 30 days old); an explicit
 * CMS_BOARD_JSON env override wins over everything.
 */
const DEFAULT_CMS_BOARD: Record<string, number> = {
  findById: 557, // uncached (findByIdRandom) — cached L1 turbo is 1571 (not DB-bound)
  findMissing: 2163, // L1 negative-cache hit — NOT raw-DB-bound (see note)
  create: 421,
  update: 240,
  listPlain: 684, // listLarge (uncached); cached listPlain is 1521 (not DB-bound)
};

/** Freshness guard: ignore recorded board entries older than this. */
const BOARD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Recorded metric names that feed each board key, in preference order
 * (HTTP layer first — includes the full middleware tax, the honest comparison
 * — then SDK/DB-layer fallbacks for ops without an HTTP record). */
const BOARD_SOURCES: Record<string, RegExp[]> = {
  findById: [
    /^HTTP: findById @ /,
    /competitive\.find_by_id/i,
    /^findById \(Warm Concurrent/i,
    /^findById \(/i,
    /^LocalCMS findById \(cold\)$/,
  ],
  findMissing: [
    /negative-cache/i,
    /competitive\.find_missing/i,
    /^findMissing \(Warm Concurrent/i,
    /^findMissing \(/i,
    /^LocalCMS findMissing/,
  ],
  create: [
    /^HTTP: .*\bcreate\b/i,
    /competitive\.create/i,
    /^create \(Warm Concurrent/i,
    /^create \(/i,
    /^LocalCMS create$/,
  ],
  update: [
    /^HTTP: .*\bupdate\b/i,
    /competitive\.update/i,
    /^update \(Warm Concurrent/i,
    /^update \(/i,
    /^LocalCMS update$/,
  ],
  listPlain: [
    /^Collection List /,
    /competitive\.list_plain/i,
    /^listPlain \(Warm Concurrent/i,
    /^listPlain \(/i,
    /^FIND_MANY \(limit 50\)$/,
  ],
};

/** Result files produced by the benchmark harness ({metric, rps, db, timestamp}). */
interface RecordedBenchEntry {
  metric?: string;
  layer?: string;
  testFile?: string;
  rps?: number;
  db?: string;
  timestamp?: string;
}

function inferEntryLayer(entry: RecordedBenchEntry): string {
  if (entry.layer) return entry.layer;
  const metric = entry.metric || "";
  if (
    entry.testFile === "competitive-workload-replica" ||
    entry.testFile === "rest-api-performance" ||
    metric.startsWith("HTTP:") ||
    /\(Warm Concurrent \d+c\)/i.test(metric)
  ) {
    return "HTTP";
  }
  return "unknown";
}

/**
 * Loads the freshest recorded CMS-board numbers from the benchmark results
 * directory for one engine. Prefers entries whose `db` field matches the
 * engine; accepts any recorded entry as a cross-machine fallback. Falls back
 * to the dated DEFAULT_CMS_BOARD when no fresh record exists — never invents
 * numbers.
 */
function loadRecordedCmsBoard(engine: string): {
  board: Record<string, number>;
  layers: Record<string, string>;
} {
  const board: Record<string, number> = { ...DEFAULT_CMS_BOARD };
  const layers: Record<string, string> = {};
  const newest: Record<
    string,
    { ts: number; rps: number; exact: boolean; layer: string; rank: number }
  > = {};
  const root = path.resolve(process.cwd(), "tests/benchmarks/results");
  if (!fs.existsSync(root)) return { board, layers };

  const now = Date.now();
  const consider = (entry: RecordedBenchEntry, exact: boolean) => {
    if (!entry || typeof entry.rps !== "number" || !entry.rps || Number.isNaN(entry.rps)) return;
    const ts = Date.parse(entry.timestamp || "");
    if (Number.isNaN(ts) || now - ts > BOARD_MAX_AGE_MS) return;
    const metric = entry.metric || "";
    for (const [key, matchers] of Object.entries(BOARD_SOURCES)) {
      const rank = matchers.findIndex((rx) => rx.test(metric));
      if (rank < 0) continue;
      const prev = newest[key];
      if (
        !prev ||
        rank < prev.rank ||
        (rank === prev.rank && (ts > prev.ts || (ts === prev.ts && exact && !prev.exact)))
      ) {
        newest[key] = { ts, rps: entry.rps, exact, layer: inferEntryLayer(entry), rank };
      }
    }
  };

  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const dbFolder = dir.name.replace(/-redis$/, "");
    const folderExact = dbFolder === engine;
    for (const file of fs.readdirSync(path.join(root, dir.name))) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(
          fs.readFileSync(path.join(root, dir.name, file), "utf8"),
        ) as RecordedBenchEntry;
        const entryExact = folderExact || raw.db === engine;
        consider(raw, entryExact);
      } catch {
        /* skip unreadable result files */
      }
    }
  }

  for (const [key, rec] of Object.entries(newest)) {
    board[key] = Math.round(rec.rps);
    layers[key] = rec.layer;
  }
  return { board, layers };
}

/** Per-engine board cache (loaded once per run). */
const CMS_BOARD_CACHE = new Map<
  string,
  { board: Record<string, number>; layers: Record<string, string> }
>();

function getCmsBoardEntry(engine: string): {
  board: Record<string, number>;
  layers: Record<string, string>;
} {
  const cached = CMS_BOARD_CACHE.get(engine);
  if (cached) return cached;
  let { board, layers } = loadRecordedCmsBoard(engine);
  const raw = process.env.CMS_BOARD_JSON;
  if (raw) {
    try {
      board = { ...board, ...JSON.parse(raw) };
      for (const key of Object.keys(JSON.parse(raw) as Record<string, number>)) {
        layers[key] = "env-override";
      }
    } catch {
      /* fall through to recorded/defaults */
    }
  }
  const entry = { board, layers };
  CMS_BOARD_CACHE.set(engine, entry);
  return entry;
}

function getCmsBoard(engine: string): Record<string, number> {
  return getCmsBoardEntry(engine).board;
}

/** Default row-count scales (nearly-empty vs full); override with --scale=1,100000 */
const SCALES = (() => {
  const arg = process.argv.find((a) => a.startsWith("--scale="))?.split("=")[1];
  if (arg)
    return arg
      .split(",")
      .map(Number)
      .filter((n) => n > 0);
  return [1, 100_000];
})();

// ──────────────────────────────────────────────────────────────────────────
// Deterministic PRNG (LCG) — pseudo-random row access without Math.random
// ──────────────────────────────────────────────────────────────────────────

const rngState = Array.from({ length: 64 }, () => 42);
function nextRand(w: number): number {
  rngState[w] = (rngState[w] * 1664525 + 1013904223) >>> 0;
  return rngState[w] / 2 ** 32;
}

/** Per-worker monotonic counters for unique insert/miss ids across iterations. */
const wCounters = Array.from({ length: 64 }, () => 0);
const counter = (w: number) => {
  wCounters[w]++;
  return wCounters[w];
};

// ──────────────────────────────────────────────────────────────────────────
// Measurement harness (fixed-duration, worker-count agnostic)
// ──────────────────────────────────────────────────────────────────────────

interface OpSample {
  op: string;
  concurrency: number;
  rps: number;
  ops: number;
  avgMs: number;
}

async function runFixedDuration(
  workerCount: number,
  op: (workerId: number) => void | Promise<void>,
): Promise<{ ops: number; durationMs: number }> {
  // Probe once so the hot loop can stay tight for synchronous engines. The
  // probe executes the op for real (worker 0); reseed-before-write keeps this
  // harmless for the write benchmarks.
  const probe = op(0);
  const isAsync = typeof (probe as { then?: unknown } | undefined)?.then === "function";
  if (isAsync) await probe;

  // ── Warmup (results discarded) ──
  const warmupEnd = performance.now() + WARMUP_MS;
  if (isAsync) {
    await Promise.all(
      Array.from({ length: workerCount }, async (_, w) => {
        while (performance.now() < warmupEnd) await op(w);
      }),
    );
  } else {
    // No await in the loop: on a single JS thread this is the true
    // single-threaded ceiling (1c ≈ 8c — expected, not a regression).
    for (let w = 0; w < workerCount; w++) {
      while (performance.now() < warmupEnd) op(w);
    }
  }

  // ── Measure ──
  const start = performance.now();
  const deadline = start + MEASURE_MS;
  const counts = Array.from({ length: workerCount }, () => 0);

  if (isAsync) {
    // The driver call dominates, so a per-op clock read is free and avoids the
    // OPS_PER_TIME_CHECK overshoot on slow ops.
    await Promise.all(
      Array.from({ length: workerCount }, async (_, w) => {
        let n = 0;
        while (performance.now() < deadline) {
          await op(w);
          n++;
        }
        counts[w] = n;
      }),
    );
  } else {
    // Amortize the clock read every OPS_PER_TIME_CHECK ops so measurement
    // overhead does not cap the measured ceiling. RPS = ops / real duration,
    // so the ≤ OPS_PER_TIME_CHECK overshoot is unbiased.
    for (let w = 0; w < workerCount; w++) {
      let n = 0;
      while (performance.now() < deadline) {
        for (let i = 0; i < OPS_PER_TIME_CHECK; i++) {
          op(w);
          n++;
        }
      }
      counts[w] = n;
    }
  }

  const durationMs = performance.now() - start;
  const ops = counts.reduce((a, b) => a + b, 0);
  return { ops, durationMs };
}

async function benchOp(
  label: string,
  workerCounts: number[],
  op: (workerId: number) => void | Promise<void>,
): Promise<OpSample[]> {
  const samples: OpSample[] = [];
  for (const c of workerCounts) {
    const { ops, durationMs } = await runFixedDuration(c, op);
    samples.push({
      op: label,
      concurrency: c,
      rps: Math.round((ops / durationMs) * 1000),
      ops,
      avgMs: durationMs / ops,
    });
  }
  return samples;
}

// ──────────────────────────────────────────────────────────────────────────
// Engine interface — setup takes the row-count scale
// ──────────────────────────────────────────────────────────────────────────

interface Engine {
  name: string;
  setup(seedRows: number): Promise<void>;
  bench(): Promise<OpSample[]>;
  /** Raw driver op behind the bare HTTP floor server (same statement as bench). */
  rawOp?(op: "findById" | "update" | "listPlain" | "insert", w: number): unknown | Promise<unknown>;
  teardown(): Promise<void>;
}

const CONCURRENCIES = [1, 8];

// ──────────────────────────────────────────────────────────────────────────
// SQLite (bun:sqlite with node:sqlite fallback) — mirrors adapter pragmas
// ──────────────────────────────────────────────────────────────────────────

class SqliteEngine implements Engine {
  name = "sqlite";
  private dbPath = path.join(os.tmpdir(), `raw-ceiling-${process.pid}.sqlite`);
  private conns: any[] = [];
  private seedRows = 0;
  /** Precomputed seed row ids — no `seed-${…}` allocation in the hot loop. */
  private seedIds: string[] = [];
  /** Precomputed non-existent ids — keeps the negative-read probe allocation-free. */
  private missingIds: string[] = [];
  private stmts: {
    find: any[];
    miss: any[];
    insert: any;
    insertMany: any;
    update: any;
    deleteStmt: any;
    list: any[];
    listNoSort: any[];
  } = {
    find: [],
    miss: [],
    insert: null,
    insertMany: null,
    update: null,
    deleteStmt: null,
    list: [],
    listNoSort: [],
  };

  private async reseed(): Promise<void> {
    const main = this.conns[this.conns.length - 1];
    main.exec("DELETE FROM content_bench");
    const now = Date.now();
    const N = this.seedRows;
    // Rebuild the id lists only when the scale changes.
    if (this.seedIds.length !== N) {
      this.seedIds = Array.from({ length: N }, (_, i) => `seed-${i}`);
    }
    if (this.missingIds.length === 0) {
      this.missingIds = Array.from({ length: 4096 }, (_, i) => `missing-${i}`);
    }
    main.exec("BEGIN");
    // Multi-row INSERT batches cut JS↔native round-trips dramatically vs single-row.
    for (let start = 0; start < N; start += SEED_CHUNK) {
      const n = Math.min(SEED_CHUNK, N - start);
      const placeholders = Array(n).fill("(?, ?, ?, ?, 0, ?, ?)").join(",");
      // Pre-size the bind array (no push growth on the 100k-row seed path).
      const args: unknown[] = Array.from({ length: n * 6 });
      let p = 0;
      for (let i = 0; i < n; i++) {
        args[p++] = this.seedIds[start + i];
        args[p++] = TENANT;
        args[p++] = PAYLOAD;
        args[p++] = STATUS;
        args[p++] = now;
        args[p++] = now;
      }
      main
        .prepare(
          `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt)
           VALUES ${placeholders}`,
        )
        .run(...args);
    }
    main.exec("COMMIT");
  }

  async setup(seedRows: number): Promise<void> {
    this.seedRows = seedRows;
    // First setup: create schema on a fresh temp file.
    if (this.conns.length === 0) {
      if (fs.existsSync(this.dbPath)) fs.unlinkSync(this.dbPath);
      const { Database } =
        typeof Bun !== "undefined"
          ? ((await import("bun:sqlite")) as any)
          : ((await import("node:sqlite")) as any);

      const mk = () => {
        const db = new Database(this.dbPath);
        db.exec("PRAGMA journal_mode=WAL");
        db.exec("PRAGMA synchronous=NORMAL");
        db.exec("PRAGMA foreign_keys=ON");
        db.exec("PRAGMA page_size=8192");
        db.exec("PRAGMA busy_timeout=30000");
        db.exec("PRAGMA temp_store=MEMORY");
        db.exec("PRAGMA mmap_size=536870912");
        db.exec("PRAGMA cache_size=-20000");
        return db;
      };

      const main = mk();
      main.exec(`CREATE TABLE IF NOT EXISTS content_bench (
        _id TEXT PRIMARY KEY,
        tenantId TEXT NOT NULL,
        data TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        isDeleted INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`);
      main.exec(
        `CREATE INDEX IF NOT EXISTS idx_content_bench_tenant_status ON content_bench (tenantId, status)`,
      );
      main.exec(
        `CREATE INDEX IF NOT EXISTS idx_content_bench_updated ON content_bench (updatedAt DESC)`,
      );
      // Composite indexes matching the production createModel DDL — the sorted
      // list probe must measure the index-served query, not a temp B-tree sort.
      main.exec(
        `CREATE INDEX IF NOT EXISTS idx_content_bench_tenant_status_updated ON content_bench (tenantId, status, updatedAt)`,
      );
      main.exec(
        `CREATE INDEX IF NOT EXISTS idx_content_bench_tenant_updated ON content_bench (tenantId, updatedAt)`,
      );

      // One connection per read worker + one write connection
      for (let w = 0; w < 9; w++) this.conns.push(mk());
      const readConns = this.conns.slice(1);
      this.stmts.find = readConns.map((c) =>
        c.prepare(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE _id = ? AND tenantId = ?`,
        ),
      );
      this.stmts.miss = this.stmts.find;
      this.stmts.list = readConns.map((c) =>
        c.prepare(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE tenantId = ? AND status = ? AND isDeleted = 0
           ORDER BY updatedAt DESC LIMIT 50`,
        ),
      );
      this.stmts.listNoSort = readConns.map((c) =>
        c.prepare(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE tenantId = ? AND status = ? AND isDeleted = 0
           LIMIT 50`,
        ),
      );
      this.stmts.insert = this.conns[0].prepare(
        `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      );
      this.stmts.insertMany = this.conns[0].prepare(
        `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt)
         VALUES ${Array(BATCH_SIZE).fill("(?, ?, ?, ?, 0, ?, ?)").join(",")}`,
      );
      this.stmts.update = this.conns[0].prepare(
        `UPDATE content_bench SET data = ?, updatedAt = ? WHERE _id = ? AND tenantId = ?`,
      );
      this.stmts.deleteStmt = this.conns[0].prepare(
        `DELETE FROM content_bench WHERE _id = ? AND tenantId = ?`,
      );
      // Keep main open until teardown (owns WAL)
      this.conns.push(main);
    }

    // (Re)seed: clear rows, keep schema + prepared statements stable across scales.
    const main = this.conns[this.conns.length - 1];
    main.exec("DELETE FROM content_bench");
    await this.reseed();
  }

  async bench(): Promise<OpSample[]> {
    const samples: OpSample[] = [];
    const now = Date.now();
    const N = this.seedRows;
    const ids = this.seedIds;
    const missing = this.missingIds;
    const missingCount = missing.length || 1;
    // Local refs so the hot loop does not re-resolve array members.
    const finds = this.stmts.find;
    const lists = this.stmts.list;
    const listsNoSort = this.stmts.listNoSort;
    const ins = this.stmts.insert;
    const upd = this.stmts.update;
    const del = this.stmts.deleteStmt;
    const insMany = this.stmts.insertMany;

    // ── Single-entry reads ──
    samples.push(
      ...(await benchOp("findById", CONCURRENCIES, (w) => {
        finds[w & 7].get(ids[(nextRand(w) * N) | 0], TENANT);
      })),
    );

    samples.push(
      ...(await benchOp("findMissing", CONCURRENCIES, (w) => {
        finds[w & 7].get(missing[(nextRand(w) * missingCount) | 0], TENANT);
      })),
    );

    // ── Many-entry reads ──
    samples.push(
      ...(await benchOp("listPlain", CONCURRENCIES, (w) => {
        lists[w & 7].all(TENANT, STATUS);
      })),
    );

    samples.push(
      ...(await benchOp("findMany50", CONCURRENCIES, (w) => {
        listsNoSort[w & 7].all(TENANT, STATUS);
      })),
    );

    // ── Single-entry writes (reseed before each so scale stays exact) ──
    const singleWrites: Array<[string, (w: number) => void]> = [
      [
        "insert",
        (w: number) => {
          ins.run(`new-${w}-${counter(w)}`, TENANT, PAYLOAD, STATUS, now, now);
        },
      ],
      [
        "update",
        (w: number) => {
          upd.run(PAYLOAD, now, ids[(nextRand(w) * N) | 0], TENANT);
        },
      ],
      [
        "delete",
        (w: number) => {
          del.run(ids[(nextRand(w) * N) | 0], TENANT);
        },
      ],
    ];
    for (const [label, op] of singleWrites) {
      await this.reseed();
      samples.push(...(await benchOp(label, CONCURRENCIES, op)));
    }

    // ── Many-entry write (single multi-row statement) ──
    await this.reseed();
    samples.push(
      ...(await benchOp("insertMany100", CONCURRENCIES, (w) => {
        const base = counter(w) * BATCH_SIZE;
        // Pre-size the bind array (no push reallocations in the hot path).
        const args: unknown[] = Array.from({ length: BATCH_SIZE * 6 });
        let p = 0;
        for (let i = 0; i < BATCH_SIZE; i++) {
          args[p++] = `bulk-${w}-${base + i}`;
          args[p++] = TENANT;
          args[p++] = PAYLOAD;
          args[p++] = STATUS;
          args[p++] = now;
          args[p++] = now;
        }
        insMany.run(...args);
      })),
    );

    return samples;
  }

  rawOp(op: "findById" | "update" | "listPlain" | "insert", w: number): unknown {
    const now = Date.now();
    const N = this.seedRows;
    const ids = this.seedIds;
    if (op === "findById") {
      return this.stmts.find[w & 7].get(ids[(nextRand(w) * N) | 0], TENANT);
    }
    if (op === "update") {
      return this.stmts.update.run(PAYLOAD, now, ids[(nextRand(w) * N) | 0], TENANT);
    }
    if (op === "insert") {
      return this.stmts.insert.run(`http-${w}-${counter(w)}`, TENANT, PAYLOAD, STATUS, now, now);
    }
    return this.stmts.list[w & 7].all(TENANT, STATUS);
  }

  async teardown(): Promise<void> {
    for (const conn of this.conns) {
      try {
        conn.close();
      } catch {
        /* already closed */
      }
    }
    try {
      fs.unlinkSync(this.dbPath);
      fs.unlinkSync(this.dbPath + "-wal");
      fs.unlinkSync(this.dbPath + "-shm");
    } catch {
      /* best effort */
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// PostgreSQL (postgres.js)
// ──────────────────────────────────────────────────────────────────────────

class PostgresEngine implements Engine {
  name = "postgresql";
  private sql: any;
  private seedRows = 0;
  private findStmt: any;
  private missStmt: any;
  private listStmt: any;
  private listNoSortStmt: any;
  private insertStmt: any;
  private insertManyStmt: any;
  private updateStmt: any;
  private deleteStmt: any;
  private now = Date.now();
  /** Precomputed seed row ids — no `seed-${…}` allocation in the hot loop. */
  private seedIds: string[] = [];
  /** Prebuilt fixed-size multi-row INSERT (never rebuilt in the hot path). */
  private insertManySql = "";

  private async reseed(): Promise<void> {
    await this.sql`TRUNCATE content_bench`;
    const N = this.seedRows;
    if (this.seedIds.length !== N) {
      this.seedIds = Array.from({ length: N }, (_, i) => `seed-${i}`);
    }
    // SEED_CHUNK × 7 params stays well under the 65535 bind limit.
    for (let start = 0; start < N; start += SEED_CHUNK) {
      const currentBatch = Math.min(SEED_CHUNK, N - start);
      // Pre-size the flat bind array (no push growth / intermediate row matrix).
      const flat: unknown[] = Array.from({ length: currentBatch * 7 });
      let p = 0;
      for (let i = 0; i < currentBatch; i++) {
        flat[p++] = this.seedIds[start + i];
        flat[p++] = TENANT;
        flat[p++] = PAYLOAD;
        flat[p++] = STATUS;
        flat[p++] = 0;
        flat[p++] = this.now;
        flat[p++] = this.now;
      }
      // Build the VALUES clause only for the actual batch size (last chunk may be smaller).
      let valuesSql = "";
      for (let i = 0; i < currentBatch; i++) {
        if (i) valuesSql += ",";
        const base = i * 7 + 1;
        valuesSql += `($${base},$${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6})`;
      }
      await this.sql.unsafe(
        `INSERT INTO content_bench (_id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt") VALUES ${valuesSql}`,
        flat,
      );
    }
  }

  async setup(seedRows: number): Promise<void> {
    this.seedRows = seedRows;
    this.now = Date.now();
    const postgres = (await import("postgres")).default;
    if (!this.sql) {
      // Ensure benchmark database exists
      const admin = postgres("postgres://postgres:postgres@127.0.0.1:5432/postgres", {
        max: 1,
        connect_timeout: 5,
      });
      const exists = await admin`SELECT 1 FROM pg_database WHERE datname = 'sveltycms_bench'`;
      if (exists.length === 0) {
        await admin`CREATE DATABASE sveltycms_bench`;
      }
      await admin.end();

      this.sql = postgres("postgres://postgres:postgres@127.0.0.1:5432/sveltycms_bench", {
        max: 10,
        connect_timeout: 5,
        prepare: true,
      });
    }

    await this.sql`CREATE TABLE IF NOT EXISTS content_bench (
      _id TEXT PRIMARY KEY,
      "tenantId" TEXT NOT NULL,
      data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      "isDeleted" INTEGER NOT NULL DEFAULT 0,
      "createdAt" BIGINT NOT NULL,
      "updatedAt" BIGINT NOT NULL
    )`;
    await this.sql`CREATE INDEX IF NOT EXISTS idx_tenant_status ON content_bench ("tenantId", status)`;
    await this.sql`CREATE INDEX IF NOT EXISTS idx_updated ON content_bench ("updatedAt" DESC)`;
    await this.sql`CREATE INDEX IF NOT EXISTS idx_tenant_status_updated ON content_bench ("tenantId", status, "updatedAt" DESC)`;
    await this.sql`CREATE INDEX IF NOT EXISTS idx_tenant_updated ON content_bench ("tenantId", "updatedAt" DESC)`;
    await this.reseed();

    this.findStmt = (id: string, tenant: string) =>
      this.sql`SELECT _id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt"
      FROM content_bench WHERE _id = ${id} AND "tenantId" = ${tenant}`;
    this.missStmt = this.findStmt;
    this.listStmt = (tenant: string, status: string) =>
      this.sql`SELECT _id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt"
      FROM content_bench WHERE "tenantId" = ${tenant} AND status = ${status} AND "isDeleted" = 0
      ORDER BY "updatedAt" DESC LIMIT 50`;
    this.listNoSortStmt = (tenant: string, status: string) =>
      this.sql`SELECT _id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt"
      FROM content_bench WHERE "tenantId" = ${tenant} AND status = ${status} AND "isDeleted" = 0
      LIMIT 50`;
    this.insertStmt = (id: string, tenant: string, data: string, status: string) =>
      this.sql`INSERT INTO content_bench (_id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt")
      VALUES (${id}, ${tenant}, ${data}, ${status}, 0, ${this.now}, ${this.now})`;
    // Prebuild the fixed-size VALUES clause once — never rebuild the SQL string
    // (or allocate an intermediate row matrix) in the hot path.
    {
      let valuesSql = "";
      for (let i = 0; i < BATCH_SIZE; i++) {
        if (i) valuesSql += ",";
        const base = i * 7 + 1;
        valuesSql += `($${base},$${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6})`;
      }
      this.insertManySql = `INSERT INTO content_bench (_id, "tenantId", data, status, "isDeleted", "createdAt", "updatedAt") VALUES ${valuesSql}`;
    }
    this.insertManyStmt = (id: string, tenant: string, data: string, status: string) => {
      const flat: unknown[] = Array.from({ length: BATCH_SIZE * 7 });
      let p = 0;
      for (let i = 0; i < BATCH_SIZE; i++) {
        flat[p++] = `${id}-${i}`;
        flat[p++] = tenant;
        flat[p++] = data;
        flat[p++] = status;
        flat[p++] = 0;
        flat[p++] = this.now;
        flat[p++] = this.now;
      }
      return this.sql.unsafe(this.insertManySql, flat);
    };
    this.updateStmt = (data: string, updatedAt: number, id: string, tenant: string) =>
      this.sql`UPDATE content_bench SET data = ${data}, "updatedAt" = ${updatedAt}
      WHERE _id = ${id} AND "tenantId" = ${tenant}`;
    this.deleteStmt = (id: string, tenant: string) =>
      this.sql`DELETE FROM content_bench WHERE _id = ${id} AND "tenantId" = ${tenant}`;
  }

  async bench(): Promise<OpSample[]> {
    const samples: OpSample[] = [];
    const N = this.seedRows;
    const ids = this.seedIds;

    samples.push(
      ...(await benchOp("findById", CONCURRENCIES, (w) =>
        this.findStmt(ids[(nextRand(w) * N) | 0], TENANT),
      )),
    );

    samples.push(
      ...(await benchOp("findMissing", CONCURRENCIES, (w) =>
        this.missStmt(`missing-${w}-${counter(w)}`, TENANT),
      )),
    );

    samples.push(
      ...(await benchOp("listPlain", CONCURRENCIES, () => this.listStmt(TENANT, STATUS))),
    );

    samples.push(
      ...(await benchOp("findMany50", CONCURRENCIES, () => this.listNoSortStmt(TENANT, STATUS))),
    );

    // ── Single-entry writes (reseed before each so scale stays exact) ──
    const singleWrites: Array<[string, (w: number) => Promise<void>]> = [
      [
        "insert",
        async (w: number) => {
          await this.insertStmt(`new-${w}-${counter(w)}`, TENANT, PAYLOAD, STATUS);
        },
      ],
      [
        "update",
        async (w: number) => {
          await this.updateStmt(PAYLOAD, this.now, ids[(nextRand(w) * N) | 0], TENANT);
        },
      ],
      [
        "delete",
        async (w: number) => {
          await this.deleteStmt(ids[(nextRand(w) * N) | 0], TENANT);
        },
      ],
    ];
    for (const [label, op] of singleWrites) {
      await this.reseed();
      samples.push(...(await benchOp(label, CONCURRENCIES, op)));
    }

    // ── Many-entry write (single multi-row statement) ──
    await this.reseed();
    samples.push(
      ...(await benchOp("insertMany100", CONCURRENCIES, async (w) => {
        await this.insertManyStmt(`bulk-${w}-${counter(w) * BATCH_SIZE}`, TENANT, PAYLOAD, STATUS);
      })),
    );

    return samples;
  }

  rawOp(op: "findById" | "update" | "listPlain" | "insert", w: number): unknown {
    const N = this.seedRows;
    const ids = this.seedIds;
    if (op === "findById") {
      return this.findStmt(ids[(nextRand(w) * N) | 0], TENANT);
    }
    if (op === "update") {
      return this.updateStmt(PAYLOAD, this.now, ids[(nextRand(w) * N) | 0], TENANT);
    }
    if (op === "insert") {
      return this.insertStmt(`http-${w}-${counter(w)}`, TENANT, PAYLOAD, STATUS);
    }
    return this.listStmt(TENANT, STATUS);
  }

  async teardown(): Promise<void> {
    if (this.sql) await this.sql.end({ timeout: 2 }).catch(() => {});
  }
}

// ──────────────────────────────────────────────────────────────────────────
// MariaDB (mysql2/promise — prepared statements via execute)
// ──────────────────────────────────────────────────────────────────────────

class MariaDbEngine implements Engine {
  name = "mariadb";
  private pool: any;
  private seedRows = 0;
  private find: any;
  private list: any;
  private listNoSort: any;
  private insert: any;
  private insertMany: any;
  private update: any;
  private deleteStmt: any;
  private now = Date.now();
  /** Precomputed seed row ids — no `seed-${…}` allocation in the hot loop. */
  private seedIds: string[] = [];

  private async reseed(): Promise<void> {
    await this.pool.query(`TRUNCATE TABLE content_bench`);
    const N = this.seedRows;
    if (this.seedIds.length !== N) {
      this.seedIds = Array.from({ length: N }, (_, i) => `seed-${i}`);
    }
    for (let start = 0; start < N; start += SEED_CHUNK) {
      const n = Math.min(SEED_CHUNK, N - start);
      const placeholders = Array(n).fill("(?, ?, ?, ?, 0, ?, ?)").join(",");
      // Pre-allocate the flat values array (avoid push re-allocations).
      const values: unknown[] = Array.from({ length: n * 6 });
      let ptr = 0;
      for (let i = 0; i < n; i++) {
        values[ptr++] = this.seedIds[start + i];
        values[ptr++] = TENANT;
        values[ptr++] = PAYLOAD;
        values[ptr++] = STATUS;
        values[ptr++] = this.now;
        values[ptr++] = this.now;
      }
      await this.pool.query(
        `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt) VALUES ${placeholders}`,
        values,
      );
    }
  }

  async setup(seedRows: number): Promise<void> {
    this.seedRows = seedRows;
    this.now = Date.now();
    const mysql = (await import("mysql2/promise")) as any;
    if (!this.pool) {
      const admin = await mysql.createConnection({
        host: "127.0.0.1",
        port: 3306,
        user: "root",
        password: "mariadb",
        connectTimeout: 5000,
      });
      await admin.query(
        "CREATE DATABASE IF NOT EXISTS sveltycms_bench CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
      );
      await admin.end();

      this.pool = mysql.createPool({
        host: "127.0.0.1",
        port: 3306,
        user: "root",
        password: "mariadb",
        database: "sveltycms_bench",
        connectionLimit: 10,
        namedPlaceholders: true,
      });
    }

    await this.pool.query(`CREATE TABLE IF NOT EXISTS content_bench (
      _id VARCHAR(64) PRIMARY KEY,
      tenantId VARCHAR(36) NOT NULL,
      data LONGTEXT NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'active',
      isDeleted TINYINT NOT NULL DEFAULT 0,
      createdAt BIGINT NOT NULL,
      updatedAt BIGINT NOT NULL
    )`);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_tenant_status ON content_bench (tenantId, status)`,
    );
    await this.pool.query(`CREATE INDEX IF NOT EXISTS idx_updated ON content_bench (updatedAt)`);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_tenant_status_updated ON content_bench (tenantId, status, updatedAt)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_tenant_updated ON content_bench (tenantId, updatedAt)`,
    );
    await this.reseed();

    // mysql2 pool has no .prepare() — execute() uses server-side prepared statements
    this.find = {
      execute: (args: any[]) =>
        this.pool.execute(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE _id = ? AND tenantId = ?`,
          args,
        ),
    };
    this.list = {
      execute: (args: any[]) =>
        this.pool.execute(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE tenantId = ? AND status = ? AND isDeleted = 0
           ORDER BY updatedAt DESC LIMIT 50`,
          args,
        ),
    };
    this.listNoSort = {
      execute: (args: any[]) =>
        this.pool.execute(
          `SELECT _id, tenantId, data, status, isDeleted, createdAt, updatedAt
           FROM content_bench WHERE tenantId = ? AND status = ? AND isDeleted = 0
           LIMIT 50`,
          args,
        ),
    };
    this.insert = {
      execute: (args: any[]) =>
        this.pool.execute(
          `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
          args,
        ),
    };
    this.insertMany = {
      execute: (args: any[]) =>
        this.pool.execute(
          `INSERT INTO content_bench (_id, tenantId, data, status, isDeleted, createdAt, updatedAt)
           VALUES ${Array(BATCH_SIZE).fill("(?, ?, ?, ?, 0, ?, ?)").join(",")}`,
          args,
        ),
    };
    this.update = {
      execute: (args: any[]) =>
        this.pool.execute(
          `UPDATE content_bench SET data = ?, updatedAt = ? WHERE _id = ? AND tenantId = ?`,
          args,
        ),
    };
    this.deleteStmt = {
      execute: (args: any[]) =>
        this.pool.execute(`DELETE FROM content_bench WHERE _id = ? AND tenantId = ?`, args),
    };
  }

  async bench(): Promise<OpSample[]> {
    const samples: OpSample[] = [];
    const N = this.seedRows;
    const ids = this.seedIds;

    samples.push(
      ...(await benchOp("findById", CONCURRENCIES, async (w) => {
        const [rows] = await this.find.execute([ids[(nextRand(w) * N) | 0], TENANT]);
        return rows;
      })),
    );

    samples.push(
      ...(await benchOp("findMissing", CONCURRENCIES, async (w) => {
        const [rows] = await this.find.execute([`missing-${w}-${counter(w)}`, TENANT]);
        return rows;
      })),
    );

    samples.push(
      ...(await benchOp("listPlain", CONCURRENCIES, async () => {
        const [rows] = await this.list.execute([TENANT, STATUS]);
        return rows;
      })),
    );

    samples.push(
      ...(await benchOp("findMany50", CONCURRENCIES, async () => {
        const [rows] = await this.listNoSort.execute([TENANT, STATUS]);
        return rows;
      })),
    );

    // ── Single-entry writes (reseed before each so scale stays exact) ──
    const singleWrites: Array<[string, (w: number) => Promise<void>]> = [
      [
        "insert",
        async (w: number) => {
          await this.insert.execute([
            `new-${w}-${counter(w)}`,
            TENANT,
            PAYLOAD,
            STATUS,
            this.now,
            this.now,
          ]);
        },
      ],
      [
        "update",
        async (w: number) => {
          await this.update.execute([PAYLOAD, this.now, ids[(nextRand(w) * N) | 0], TENANT]);
        },
      ],
      [
        "delete",
        async (w: number) => {
          await this.deleteStmt.execute([ids[(nextRand(w) * N) | 0], TENANT]);
        },
      ],
    ];
    for (const [label, op] of singleWrites) {
      await this.reseed();
      samples.push(...(await benchOp(label, CONCURRENCIES, op)));
    }

    // ── Many-entry write (single multi-row statement) ──
    await this.reseed();
    samples.push(
      ...(await benchOp("insertMany100", CONCURRENCIES, async (w) => {
        const base = counter(w) * BATCH_SIZE;
        // Pre-size the bind array (no push reallocations in the hot path).
        const args: unknown[] = Array.from({ length: BATCH_SIZE * 6 });
        let p = 0;
        for (let i = 0; i < BATCH_SIZE; i++) {
          args[p++] = `bulk-${w}-${base + i}`;
          args[p++] = TENANT;
          args[p++] = PAYLOAD;
          args[p++] = STATUS;
          args[p++] = this.now;
          args[p++] = this.now;
        }
        await this.insertMany.execute(args);
      })),
    );

    return samples;
  }

  async rawOp(op: "findById" | "update" | "listPlain" | "insert", w: number): Promise<unknown> {
    const N = this.seedRows;
    const ids = this.seedIds;
    if (op === "findById") {
      const [rows] = await this.find.execute([ids[(nextRand(w) * N) | 0], TENANT]);
      return rows;
    }
    if (op === "update") {
      return this.update.execute([PAYLOAD, this.now, ids[(nextRand(w) * N) | 0], TENANT]);
    }
    if (op === "insert") {
      return this.insert.execute([
        `http-${w}-${counter(w)}`,
        TENANT,
        PAYLOAD,
        STATUS,
        this.now,
        this.now,
      ]);
    }
    const [rows] = await this.list.execute([TENANT, STATUS]);
    return rows;
  }

  async teardown(): Promise<void> {
    if (this.pool) await this.pool.end().catch(() => {});
  }
}

// ──────────────────────────────────────────────────────────────────────────
// MongoDB (top-level mongodb driver ^8.0.0 — separate from Mongoose's nested ~7.9)
// ──────────────────────────────────────────────────────────────────────────

class MongoEngine implements Engine {
  name = "mongodb";
  private client: any;
  private col: any;
  private seedRows = 0;
  private now = Date.now();
  /** Precomputed seed row ids — no `seed-${…}` allocation in the hot loop. */
  private seedIds: string[] = [];

  private async reseed(): Promise<void> {
    await this.col.deleteMany({}).catch(() => {});
    const N = this.seedRows;
    if (this.seedIds.length !== N) {
      this.seedIds = Array.from({ length: N }, (_, i) => `seed-${i}`);
    }
    const CHUNK = 10_000;
    for (let start = 0; start < N; start += CHUNK) {
      const n = Math.min(CHUNK, N - start);
      // Pre-size the doc array (no Array.from mapper closure).
      const docs: unknown[] = Array.from({ length: n });
      for (let i = 0; i < n; i++) {
        docs[i] = {
          _id: this.seedIds[start + i],
          tenantId: TENANT,
          data: PAYLOAD,
          status: STATUS,
          isDeleted: 0,
          createdAt: this.now,
          updatedAt: this.now,
        };
      }
      await this.col.insertMany(docs, { ordered: false });
    }
  }

  async setup(seedRows: number): Promise<void> {
    this.seedRows = seedRows;
    this.now = Date.now();
    // Raw driver path: only this benchmark imports `mongodb` directly.
    const { MongoClient } = await import("mongodb");
    if (!this.client) {
      this.client = new MongoClient("mongodb://127.0.0.1:27017", {
        maxPoolSize: 10,
        serverSelectionTimeoutMS: 5000,
      });
      await this.client.connect();
      const db = this.client.db("sveltycms_bench");
      await db.dropCollection("content_bench").catch(() => {});
      this.col = db.collection("content_bench");
      await this.col.createIndex({ tenantId: 1, status: 1 });
      await this.col.createIndex({ updatedAt: -1 });
      await this.col.createIndex({ tenantId: 1, status: 1, updatedAt: -1 });
      await this.col.createIndex({ tenantId: 1, updatedAt: -1 });
    } else {
      await this.col.drop().catch(() => {});
      this.col = this.client.db("sveltycms_bench").collection("content_bench");
      await this.col.createIndex({ tenantId: 1, status: 1 });
      await this.col.createIndex({ updatedAt: -1 });
      await this.col.createIndex({ tenantId: 1, status: 1, updatedAt: -1 });
      await this.col.createIndex({ tenantId: 1, updatedAt: -1 });
    }

    // Seed in insertMany chunks
    await this.reseed();
  }

  async bench(): Promise<OpSample[]> {
    const samples: OpSample[] = [];
    const N = this.seedRows;
    const ids = this.seedIds;
    const projection = {
      _id: 1,
      tenantId: 1,
      data: 1,
      status: 1,
      isDeleted: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    samples.push(
      ...(await benchOp("findById", CONCURRENCIES, (w) =>
        this.col.findOne({ _id: ids[(nextRand(w) * N) | 0], tenantId: TENANT }, { projection }),
      )),
    );

    samples.push(
      ...(await benchOp("findMissing", CONCURRENCIES, (w) =>
        this.col.findOne({ _id: `missing-${w}-${counter(w)}`, tenantId: TENANT }, { projection }),
      )),
    );

    samples.push(
      ...(await benchOp("listPlain", CONCURRENCIES, () =>
        this.col
          .find({ tenantId: TENANT, status: STATUS, isDeleted: 0 })
          .sort({ updatedAt: -1 })
          .limit(50)
          .toArray(),
      )),
    );

    samples.push(
      ...(await benchOp("findMany50", CONCURRENCIES, () =>
        this.col.find({ tenantId: TENANT, status: STATUS, isDeleted: 0 }).limit(50).toArray(),
      )),
    );

    // ── Single-entry writes (reseed before each so scale stays exact) ──
    const singleWrites: Array<[string, (w: number) => Promise<void>]> = [
      [
        "insert",
        async (w: number) => {
          await this.col.insertOne({
            _id: `new-${w}-${counter(w)}`,
            tenantId: TENANT,
            data: PAYLOAD,
            status: STATUS,
            isDeleted: 0,
            createdAt: this.now,
            updatedAt: this.now,
          });
        },
      ],
      [
        "update",
        async (w: number) => {
          await this.col.updateOne(
            { _id: ids[(nextRand(w) * N) | 0], tenantId: TENANT },
            { $set: { data: PAYLOAD, updatedAt: this.now } },
          );
        },
      ],
      [
        "delete",
        async (w: number) => {
          await this.col.deleteOne({ _id: ids[(nextRand(w) * N) | 0], tenantId: TENANT });
        },
      ],
    ];
    for (const [label, op] of singleWrites) {
      await this.reseed();
      samples.push(...(await benchOp(label, CONCURRENCIES, op)));
    }

    // ── Many-entry write (single bulkWrite) ──
    await this.reseed();
    samples.push(
      ...(await benchOp("insertMany100", CONCURRENCIES, (w) => {
        const base = counter(w) * BATCH_SIZE;
        // Pre-size the doc array (no Array.from mapper closure).
        const docs: unknown[] = Array.from({ length: BATCH_SIZE });
        for (let i = 0; i < BATCH_SIZE; i++) {
          docs[i] = {
            _id: `bulk-${w}-${base + i}`,
            tenantId: TENANT,
            data: PAYLOAD,
            status: STATUS,
            isDeleted: 0,
            createdAt: this.now,
            updatedAt: this.now,
          };
        }
        return this.col.insertMany(docs, { ordered: false });
      })),
    );

    return samples;
  }

  rawOp(op: "findById" | "update" | "listPlain" | "insert", w: number): unknown {
    const N = this.seedRows;
    const ids = this.seedIds;
    const projection = {
      _id: 1,
      tenantId: 1,
      data: 1,
      status: 1,
      isDeleted: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    if (op === "findById") {
      return this.col.findOne(
        { _id: ids[(nextRand(w) * N) | 0], tenantId: TENANT },
        { projection },
      );
    }
    if (op === "update") {
      return this.col.updateOne(
        { _id: ids[(nextRand(w) * N) | 0], tenantId: TENANT },
        { $set: { data: PAYLOAD, updatedAt: this.now } },
      );
    }
    if (op === "insert") {
      return this.col.insertOne({
        _id: `http-${w}-${counter(w)}`,
        tenantId: TENANT,
        data: PAYLOAD,
        status: STATUS,
        isDeleted: 0,
        createdAt: this.now,
        updatedAt: this.now,
      });
    }
    return this.col
      .find({ tenantId: TENANT, status: STATUS, isDeleted: 0 })
      .sort({ updatedAt: -1 })
      .limit(50)
      .toArray();
  }

  async teardown(): Promise<void> {
    if (this.client) await this.client.close().catch(() => {});
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Reporting — dual-scale truth table
// ──────────────────────────────────────────────────────────────────────────

const OP_LABELS: Record<string, string> = {
  findById: "findById",
  findMissing: "findMissing",
  listPlain: "listPlain (sort)",
  findMany50: "findMany (50)",
  insert: "insert (1)",
  update: "update (1)",
  delete: "delete (1)",
  insertMany100: "insertMany (100)",
};

function fmtMs(ms: number): string {
  if (ms < 0.001) return `${(ms * 1000).toFixed(1)}µs`;
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  return `${ms.toFixed(2)}ms`;
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function printTable(
  engine: string,
  scaleResults: Map<number, OpSample[]>,
  floorSamples?: Map<string, OpSample>,
) {
  const scales = [...scaleResults.keys()].sort((a, b) => a - b);
  const s1 = scales[0];
  const s2 = scales[1] ?? scales[0];
  const get = (scale: number, op: string, c: number) =>
    scaleResults.get(scale)?.find((x) => x.op === op && x.concurrency === c);

  console.log(
    `\n┌── ${engine.toUpperCase()} — RAW ENGINE CEILING (${fmtNum(s1)} vs ${fmtNum(s2)} rows)`,
  );
  console.log(
    `│ op                  conc  RPS@${fmtNum(s1).padEnd(5)} lat@${fmtNum(s1).padEnd(6)}  RPS@${fmtNum(s2).padEnd(5)} lat@${fmtNum(s2).padEnd(6)}  ΔRPS   vs CMS`,
  );
  console.log(`├────────────────────────────────────────────────────────────────────────────────`);

  for (const op of Object.keys(OP_LABELS)) {
    for (const c of CONCURRENCIES) {
      const a = get(s1, op, c);
      const b = get(s2, op, c);
      if (!a || !b) continue;
      const delta = a.rps > 0 ? b.rps / a.rps : 0;
      const cmsKey = op === "insert" ? "create" : op;
      const cms = c === 8 ? getCmsBoard(engine)[cmsKey] : undefined;
      // 🎯 HONEST YARDSTICK: over HTTP the binding ceiling is the raw HTTP
      // floor (driver + transport + JSON framing) — the in-process driver
      // ceiling is only reachable via LocalCMS/SDK records. Prefer floor % for
      // HTTP-layer CMS records; fall back to ceil % for SDK/DB-layer records.
      let cmsStr = "—";
      if (cms) {
        const { layers } = getCmsBoardEntry(engine);
        const layer = layers[cmsKey] || "default";
        const comparable = layer === "HTTP" || layer === "env-override";
        const floor = comparable ? floorSamples?.get(cmsKey) : undefined;
        const vsFloor = comparable && floor && floor.rps > 0;
        const pct = vsFloor
          ? Math.round((cms / floor!.rps) * 100)
          : Math.round((cms / b.rps) * 100);
        cmsStr = `${String(cms).padStart(4)} RPS (${pct}% of ${vsFloor ? "HTTP floor" : "driver ceil"})`;
      }
      console.log(
        `│ ${OP_LABELS[op].padEnd(21)}  ${String(c).padStart(3)}  ${fmtNum(a.rps).padStart(6)}  ${fmtMs(a.avgMs).padStart(8)}  ${fmtNum(b.rps).padStart(6)}  ${fmtMs(b.avgMs).padStart(8)}  ${(delta >= 1 ? "+" : "") + delta.toFixed(2)}×  ${cmsStr}`,
      );
    }
  }
  console.log(`└────────────────────────────────────────────────────────────────────────────────`);
  console.log(
    `  CMS yardstick: % of HTTP floor when a floor sample + HTTP-layer CMS record exist (the ` +
      `honest middleware tax); % of driver ceil otherwise (SDK/DB-layer records).`,
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Raw HTTP floor — bare node:http + driver + JSON (no CMS middleware)
// ──────────────────────────────────────────────────────────────────────────
//
// The engine ceiling above measures an IN-PROCESS driver call, so comparing
// it to CMS HTTP RPS mixes domains (HTTP÷driver ≈ 1-10%). The honest floor
// for a full-stack CMS is the same op served over HTTP with minimal JSON
// framing — the remaining gap is the actual CMS middleware tax.

const RAW_HTTP_OPS: Array<{
  op: "findById" | "update" | "listPlain" | "insert";
  label: string;
  method: string;
  path: string;
}> = [
  { op: "findById", label: "findById", method: "GET", path: "/entry" },
  { op: "update", label: "update", method: "POST", path: "/entry" },
  { op: "insert", label: "create", method: "POST", path: "/create" },
  { op: "listPlain", label: "listPlain", method: "GET", path: "/list" },
];

async function startRawHttpServer(
  engine: Engine,
): Promise<{ port: number; close: () => Promise<void> }> {
  const http = await import("node:http");
  let w = 0; // round-robin worker index (mirrors bench worker selection)
  const server = http.createServer(async (req, res) => {
    try {
      const worker = w++ % 8;
      if (req.method === "GET" && req.url?.startsWith("/entry")) {
        await engine.rawOp!("findById", worker);
      } else if (req.method === "POST" && req.url?.startsWith("/entry")) {
        await engine.rawOp!("update", worker);
      } else if (req.method === "POST" && req.url?.startsWith("/create")) {
        await engine.rawOp!("insert", worker);
      } else if (req.method === "GET" && req.url?.startsWith("/list")) {
        await engine.rawOp!("listPlain", worker);
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    port: address.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function benchRawHttpFloor(engine: Engine): Promise<Map<string, OpSample> | undefined> {
  if (typeof engine.rawOp !== "function") return;
  const { port, close } = await startRawHttpServer(engine);
  const base = `http://127.0.0.1:${port}`;
  const floorSamples = new Map<string, OpSample>();
  try {
    for (const { op, label, method, path } of RAW_HTTP_OPS) {
      const samples = await benchOp(`httpFloor.${op}`, [8], async () => {
        const res = await fetch(`${base}${path}`, { method, signal: AbortSignal.timeout(5000) });
        await res.arrayBuffer();
      });
      const s = samples.find((x) => x.concurrency === 8);
      if (s) floorSamples.set(label, s);
    }
  } finally {
    await close().catch(() => {});
  }

  const { board, layers } = getCmsBoardEntry(engine.name);
  console.log(`\n┌── ${engine.name.toUpperCase()} — RAW HTTP FLOOR (driver + HTTP + JSON, no CMS)`);
  console.log(`│ op          floor RPS   floor lat   CMS RPS   CMS/floor (middleware tax)`);
  console.log(`├─────────────────────────────────────────────────────────────────────────`);
  for (const { op, label } of RAW_HTTP_OPS) {
    const s = floorSamples.get(label);
    if (!s) continue;
    const cms = board[label] ?? board[op] ?? 0;
    const layer = layers[label] || layers[op] || "default";
    // Only HTTP-layer CMS records are comparable to the HTTP floor. SDK/DB
    // records (in-process) or dated defaults would flatter the ratio.
    const comparable = layer === "HTTP" || layer === "env-override";
    const pct = comparable && cms > 0 ? Math.round((cms / s.rps) * 100) : 0;
    const tax = comparable ? `${String(pct).padStart(3)}%` : "— (no HTTP record)";
    console.log(
      `│ ${label.padEnd(12)}  ${fmtNum(s.rps).padStart(9)}   ${fmtMs(s.avgMs).padStart(9)}   ${String(cms).padStart(7)}   ${tax}`,
    );
  }
  console.log(`└─────────────────────────────────────────────────────────────────────────`);
  return floorSamples;
}

// ──────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────

async function main() {
  const filter = process.argv
    .find((a) => a.startsWith("--db="))
    ?.split("=")[1]
    .toLowerCase()
    .split(",") || ["sqlite", "postgresql", "mariadb", "mongodb"];

  const engines: Engine[] = [];
  if (filter.includes("sqlite")) engines.push(new SqliteEngine());
  if (filter.includes("postgresql") || filter.includes("postgres"))
    engines.push(new PostgresEngine());
  if (filter.includes("mariadb")) engines.push(new MariaDbEngine());
  if (filter.includes("mongodb") || filter.includes("mongo")) engines.push(new MongoEngine());

  if (engines.length === 0) {
    console.error("No engines matched. Use --db=sqlite,postgresql,mariadb,mongodb");
    process.exit(1);
  }

  console.log(`\n🚀 RAW DB CEILING PROBE — ${engines.map((e) => e.name.toUpperCase()).join(", ")}`);
  console.log(
    `   Ops: findById / findMissing / listPlain / findMany50 / insert / update / delete / insertMany100 @ ${CONCURRENCIES.join("+")}c`,
  );
  console.log(
    `   Scales: ${SCALES.map((s) => s.toLocaleString()).join(" rows, ")} rows · warmup ${WARMUP_MS}ms + measure ${MEASURE_MS}ms per op · payload ${PAYLOAD.length} B`,
  );
  console.log(`   Machine: ${os.cpus().length} cores ${os.cpus()[0]?.model || ""}`);

  for (let e = 0; e < engines.length; e++) {
    const engine = engines[e];
    if (!engine) continue;
    try {
      const scaleResults = new Map<number, OpSample[]>();
      for (let i = 0; i < SCALES.length; i++) {
        const scale = SCALES[i];
        console.log(`\n── ${engine.name}: seeding ${scale.toLocaleString()} rows...`);
        const t0 = performance.now();
        await engine.setup(scale);
        console.log(`   seeded in ${(performance.now() - t0).toFixed(0)}ms`);
        const samples = await engine.bench();
        scaleResults.set(scale, samples);
      }
      // Measure the bare-HTTP floor FIRST so the ceiling table can cite
      // "% of HTTP floor" (the honest yardstick) instead of the unreachable
      // in-process driver % for HTTP-layer CMS records.
      const floorSamples = await benchRawHttpFloor(engine);
      printTable(engine.name, scaleResults, floorSamples);
    } catch (err: any) {
      console.error(`\n❌ ${engine.name} FAILED: ${err?.message || err}`);
      if (process.env.RAW_CEILING_DEBUG === "true") console.error(err?.stack);
    } finally {
      await engine.teardown().catch(() => {});
    }
  }

  console.log(
    `\n✅ Done. ΔRPS = 100k RPS ÷ 1k RPS (1.0 = latency-neutral; <1 = degrades at scale).`,
  );
  console.log(
    `   Engine ceiling = in-process driver (unreachable over HTTP; reachable via LocalCMS).` +
      ` Raw HTTP floor = driver + HTTP + JSON framing — CMS/floor % is the honest middleware tax.`,
  );
  console.log(
    `   CMS column: freshest recorded benchmark (tests/benchmarks/results/, ≤30 days, ` +
      `HTTP layer preferred, SDK/DB fallback where no HTTP record exists). ` +
      `CMS_BOARD_JSON env wins over everything.`,
  );
  console.log(`   Cached CMS paths (L1 turbo / negative-cache) are not DB-bound.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
