/**
 * @file tests/benchmarks/virtual-query-federation.test.ts
 * @description Phase 0 benchmark — virtual query passthrough engine overhead.
 *
 * Measures LocalCMS virtualCollections path with mocked REST connector.
 * Live Postgres leg runs on each CMS adapter in the benchmark matrix (sqlite,
 * mongodb, mariadb, postgresql) with an external Docker Postgres connector fixture.
 * Record with: BENCHMARK_RECORD=1 bun test tests/benchmarks/virtual-query-federation.test.ts
 */

import {
  test,
  runBenchmark,
  getDbType,
  printTruthTable,
  exportResult,
} from "./modules/benchmark-utils";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import "../unit/bun-preload.ts";
import { vi } from "vitest";

vi.mock("@src/utils/license-manager", () => ({
  checkExtensionLicense: vi.fn(async () => ({
    active: true,
    hasLicense: true,
    daysRemaining: null,
  })),
}));

async function runVirtualFederationBenchmark() {
  console.log(`🚀 Virtual Query Federation POC Benchmark (${getDbType().toUpperCase()})...\n`);

  const { executeVirtualRead } =
    await import("@plugins/unified-data-hub/server/virtual-query-engine");
  const { buildWordPressVirtualCollection, getWordPressRestEndpoint } =
    await import("@plugins/unified-data-hub/server/shared-schema/wordpress-rest");

  const TENANT = "default";
  const CONNECTOR_ID = "bench-conn";
  const COLLECTION_ID = "bench-vc";

  const mockPosts = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1,
    title: `Post ${i}`,
    slug: `post-${i}`,
    status: "publish",
    content: "x",
    excerpt: "y",
    date: "2026-07-08",
    modified: "2026-07-08",
    author: 1,
    featured_media: 0,
  }));
  const mockPayload = JSON.stringify(mockPosts);

  // The connector now fetches through `safeFetch` (DNS-pinned `node:http`
  // transport under Bun), which deliberately bypasses `globalThis.fetch` — a
  // mocked global fetch no longer intercepts the REST read. Serve the fixture
  // from a real loopback HTTP server instead: same contract, real wire path.
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "X-WP-Total": "512",
      "Content-Length": Buffer.byteLength(mockPayload),
    });
    res.end(mockPayload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const connector = {
    _id: CONNECTOR_ID,
    tenantId: TENANT,
    name: "Bench REST",
    type: "rest" as const,
    enabled: true,
    config: { baseUrl: `http://127.0.0.1:${port}` },
    allowedHosts: ["127.0.0.1"],
    capabilities: {
      filterPushdown: false,
      sortPushdown: false,
      joinable: false as const,
      maxPageSize: 100,
      supportsTransactions: false,
      staleness: "real-time" as const,
      ttlSeconds: 0,
    },
    health: "ok" as const,
    createdAt: "2026-07-08T00:00:00.000Z",
    updatedAt: "2026-07-08T00:00:00.000Z",
  };

  const collection = {
    _id: COLLECTION_ID,
    ...buildWordPressVirtualCollection("posts", CONNECTOR_ID, TENANT),
    tenantId: TENANT,
    enabled: true,
    createdAt: "2026-07-08T00:00:00.000Z",
    updatedAt: "2026-07-08T00:00:00.000Z",
  };
  collection.source.endpoint = getWordPressRestEndpoint("posts");

  const db = {
    crud: {
      findOne: async (col: string, query: any) => {
        if (col.includes("virtual_schemas") && (query.slug === "wp-articles" || query._id)) {
          return { success: true, data: collection };
        }
        if (col.includes("connectors") && query._id === CONNECTOR_ID) {
          return { success: true, data: connector };
        }
        return { success: true, data: null };
      },
      findMany: async () => ({ success: true, data: [] }),
      insert: async () => ({ success: true }),
    },
  } as any;

  const opts = {
    tenantId: TENANT,
    user: { isAdmin: true, role: "admin" },
    limit: 25,
    bypassCache: true,
  };

  const ITERATIONS = 200;
  const WARMUP = 20;

  try {
    const result = await runBenchmark({
      name: "Virtual Read Passthrough (mock REST)",
      iterations: ITERATIONS,
      warmupIterations: WARMUP,
      runs: 3,
      concurrency: 1,
      silent: true,
      onIteration: async () => {
        const r = await executeVirtualRead(db, "wp-articles", opts);
        if (!r.data?.length) throw new Error("empty result");
      },
    });

    printTruthTable({
      title: "Virtual Query Federation (Mock REST)",
      results: [{ ...result, layer: "Federation", shortLabel: "Passthrough" }],
    });
    await exportResult(result);
    console.log("\n✅ Phase 0 benchmark baseline recorded (mock REST connector).");
    console.log("   Target v1.0: p95 < 50ms LocalCMS + local DB; < 500ms with external REST.\n");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runLivePostgresFederationBenchmark() {
  const { isPostgresFixtureReachable } =
    await import("@plugins/unified-data-hub/server/postgres-fixture");
  const reachable = await isPostgresFixtureReachable();
  if (!reachable) {
    console.log("⏭️ Skipping live Postgres federation benchmark (Docker Postgres unreachable).\n");
    return;
  }

  const cmsDb = getDbType().toUpperCase();
  console.log(`🚀 Virtual Query Federation LIVE Benchmark (CMS ${cmsDb} → external Postgres)...\n`);

  const { ensureFullInitialization, getDb } = await import("@src/databases/db");
  await ensureFullInitialization();
  const db = getDb();
  if (!db) throw new Error("Database not initialized");

  const { seedUnifiedDataHub } = await import("@plugins/unified-data-hub/server/hub-test-seed");
  const { executeVirtualRead } =
    await import("@plugins/unified-data-hub/server/virtual-query-engine");

  await seedUnifiedDataHub(db, "default", { rowCount: 100 });

  const opts = {
    tenantId: "default",
    user: { isAdmin: true, role: "admin" },
    limit: 100,
    bypassCache: true,
  };

  const result = await runBenchmark({
    name: "Virtual Read Passthrough (live Postgres)",
    iterations: 50,
    warmupIterations: 10,
    runs: 3,
    concurrency: 1,
    silent: true,
    onIteration: async () => {
      const r = await executeVirtualRead(db, "bench-articles", opts);
      if (r.data?.length !== 100) throw new Error(`expected 100 rows, got ${r.data?.length}`);
    },
  });

  printTruthTable({
    title: "Virtual Query Federation (Live Postgres)",
    results: [{ ...result, layer: "Federation", shortLabel: "Postgres 100 rows" }],
  });
  await exportResult(result);

  const p95 = result.p95Ms ?? 0;
  if (p95 > 50) {
    console.log(
      `⚠️  Live Postgres p95 ${p95.toFixed(2)}ms exceeds 50ms target (pool-per-query v1.0).\n`,
    );
  } else {
    console.log(`✅ Live Postgres p95 ${p95.toFixed(2)}ms within 50ms target.\n`);
  }
}

async function runLiveWordPressRestFederationBenchmark() {
  // Database-agnostic: uses a mock db with in-process WordPress REST fixture.
  // No Docker Postgres or CMS database initialization needed — works with any
  // adapter and any environment.
  const cmsDb = getDbType().toUpperCase();
  console.log(`🚀 Virtual Query Federation LIVE Benchmark (${cmsDb} → WP REST)...\n`);

  const { executeVirtualRead } =
    await import("@plugins/unified-data-hub/server/virtual-query-engine");
  const { buildWordPressVirtualCollection } =
    await import("@plugins/unified-data-hub/server/shared-schema/wordpress-rest");
  const {
    startWordPressRestFixture,
    stopWordPressRestFixture,
    WORDPRESS_FIXTURE_CONNECTOR_ID,
    WORDPRESS_FIXTURE_SLUG,
  } = await import("@plugins/unified-data-hub/server/rest-fixture");

  // Start in-process WordPress REST mock server (no external dependency)
  const baseUrl = await startWordPressRestFixture({ rowCount: 50 });
  console.log(`   Fixture listening at ${baseUrl}\n`);

  const TENANT = "default";
  const COLLECTION_ID = "udh-rest-fixture-vc";

  // Build connector config pointing to the live mock server
  const connector = {
    _id: WORDPRESS_FIXTURE_CONNECTOR_ID as string,
    tenantId: TENANT,
    name: "WordPress REST Fixture",
    type: "rest" as const,
    enabled: true,
    config: { baseUrl },
    allowedHosts: ["127.0.0.1", "localhost"],
    capabilities: {
      filterPushdown: false,
      sortPushdown: false,
      joinable: false as const,
      maxPageSize: 100,
      supportsTransactions: false,
      staleness: "real-time" as const,
      ttlSeconds: 0,
    },
    health: "ok" as const,
    createdAt: "2026-07-09T00:00:00.000Z",
    updatedAt: "2026-07-09T00:00:00.000Z",
  };

  // Build virtual collection using the shared WordPress REST schema
  const wpDef = buildWordPressVirtualCollection("posts", String(connector._id), TENANT);
  const collection = {
    _id: COLLECTION_ID,
    ...wpDef,
    tenantId: TENANT,
    enabled: true,
    createdAt: "2026-07-09T00:00:00.000Z",
    updatedAt: "2026-07-09T00:00:00.000Z",
  };

  // Mock db — returns connector + virtual collection from the fixture
  const db = {
    crud: {
      findOne: async (col: string, query: any) => {
        if (
          col.includes("virtual_schemas") &&
          (query.slug === WORDPRESS_FIXTURE_SLUG || query._id === COLLECTION_ID)
        ) {
          return { success: true, data: collection };
        }
        if (col.includes("connectors") && query._id === WORDPRESS_FIXTURE_CONNECTOR_ID) {
          return { success: true, data: connector };
        }
        return { success: true, data: null };
      },
      findMany: async () => ({ success: true, data: [] }),
      insert: async () => ({ success: true }),
    },
  } as any;

  const opts = {
    tenantId: TENANT,
    user: { isAdmin: true, role: "admin" as const },
    limit: 25,
    bypassCache: true,
  };

  // Run benchmark — executeVirtualRead makes real HTTP calls to the in-process fixture
  const result = await runBenchmark({
    name: "Virtual Read Passthrough (live WordPress REST)",
    iterations: 50,
    warmupIterations: 10,
    runs: 3,
    concurrency: 1,
    silent: true,
    onIteration: async () => {
      const r = await executeVirtualRead(db, WORDPRESS_FIXTURE_SLUG, opts);
      if (r.data?.length !== 25) throw new Error(`expected 25 rows, got ${r.data?.length}`);
    },
  });

  printTruthTable({
    title: "Virtual Query Federation (Live WordPress REST)",
    results: [{ ...result, layer: "Federation", shortLabel: "REST 25 rows" }],
  });
  await exportResult(result);

  const p95 = result.p95Ms ?? 0;
  console.log(`✅ Live WordPress REST p95 ${p95.toFixed(2)}ms (target < 500ms external REST).\n`);

  // Clean up in-process mock server
  await stopWordPressRestFixture().catch(() => {});
}

test("Virtual Query Federation Live Postgres Benchmark", async () => {
  try {
    await runLivePostgresFederationBenchmark();
  } catch (e: any) {
    process.stderr.write(`[FAIL:live-postgres] ${e?.stack || e?.message || e}\n`);
    throw e;
  }
}, 180000);

test("Virtual Query Federation Live WordPress REST Benchmark", async () => {
  try {
    await runLiveWordPressRestFederationBenchmark();
  } catch (e: any) {
    process.stderr.write(`[FAIL:wp-rest] ${e?.stack || e?.message || e}\n`);
    throw e;
  }
}, 180000);

test("Virtual Query Federation POC Benchmark", async () => {
  try {
    await runVirtualFederationBenchmark();
  } catch (e: any) {
    process.stderr.write(`[FAIL:poc] ${e?.stack || e?.message || e}\n`);
    throw e;
  }
}, 120000);
