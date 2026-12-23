/**
 * @file tests/unit/utils/benchmark-sandbox.test.ts
 * @description Unit tests for local vs CI-fresh benchmark isolation contract.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sandbox from "@utils/benchmark-sandbox";

const ROOT = process.cwd();
const PRIVATE_TS = path.join(ROOT, "config", "private.ts");
const SANDBOX_COMPILED = path.join(
  ROOT,
  ".compiledCollections",
  "test-collections",
  "_local_sandbox",
);

describe("benchmark-sandbox", () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    process.env = { ...envSnapshot };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = { ...envSnapshot };
    vi.restoreAllMocks();
  });

  it("resolves local profile when developer private.ts exists", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    expect(sandbox.resolveBenchmarkProfile()).toBe("local");
    expect(sandbox.isLocalBenchmarkSandbox()).toBe(true);
  });

  it("resolves ci-fresh profile when private.ts is absent", () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    vi.stubEnv("BENCHMARK", "true");

    expect(sandbox.resolveBenchmarkProfile()).toBe("ci-fresh");
    expect(sandbox.isCiFreshBenchmark()).toBe(true);
  });

  it("redirects compiled collections path under local sandbox", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    expect(sandbox.resolveCompiledCollectionsPath(null)).toBe(
      path.join(SANDBOX_COMPILED, "global"),
    );
  });

  it("redirects compiled collections to the harness root outside benchmarks", () => {
    vi.stubEnv("BENCHMARK", "");
    const harnessRoot = path.join(ROOT, ".compiledCollections", "test-collections");

    expect(sandbox.resolveCompiledCollectionsPath(null)).toBe(harnessRoot);
    expect(sandbox.resolveCompiledCollectionsPath("global")).toBe(harnessRoot);
    expect(sandbox.resolveCompiledCollectionsPath("iso-tenant-a")).toBe(
      path.join(harnessRoot, "iso-tenant-a"),
    );
    // The live root must remain the answer for a normal dev/prod process.
    expect(sandbox.resolveCompiledCollectionsPath(undefined)).toBe(harnessRoot);
  });

  it("blocks writes to live manifest path during local benchmark", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    const liveManifest = path.join(ROOT, ".compiledCollections", ".compilation-manifest.json");

    expect(() => sandbox.assertLiveDataWriteAllowed(liveManifest)).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(SANDBOX_COMPILED, ".compilation-manifest.json")),
    ).not.toThrow();
  });

  it("honours explicit BENCHMARK_PROFILE override", () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
    vi.stubEnv("BENCHMARK_PROFILE", "ci-fresh");

    expect(sandbox.resolveBenchmarkProfile()).toBe("ci-fresh");
  });

  it("blocks writes to config/private.ts during local benchmark", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    expect(() => sandbox.assertLiveDataWriteAllowed(PRIVATE_TS)).toThrow(/SECURITY VIOLATION/);
  });

  it("assertBenchmarkDbIsolation throws when DB_NAME matches live private.ts", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.spyOn(fs, "readFileSync").mockReturnValue(
      'export const privateEnv = { DB_NAME: "sveltycms_test" };',
    );
    vi.stubEnv("BENCHMARK", "true");
    vi.stubEnv("DB_NAME", "sveltycms_test");

    expect(() => sandbox.assertBenchmarkDbIsolation("sqlite")).toThrow(
      /matches live config\/private\.ts/,
    );
  });

  it("getBenchmarkIsolationSummary marks local config protected", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    const summary = sandbox.getBenchmarkIsolationSummary("sqlite");
    expect(summary.profile).toBe("local");
    expect(summary.liveConfigProtected).toBe(true);
    expect(summary.dbName).toBe("benchmark_shared");
    expect(summary.configSyncRoot).toBe(path.join(ROOT, "test-config-sync"));
  });

  it("resolves the live config/sync root outside a benchmark", () => {
    expect(sandbox.resolveConfigSyncRoot()).toBe(path.join(ROOT, "config", "sync"));
  });

  it("honours an explicit SVELTY_CONFIG_SYNC_DIR", () => {
    vi.stubEnv("SVELTY_CONFIG_SYNC_DIR", "scratch/config-sync");

    expect(sandbox.resolveConfigSyncRoot()).toBe(path.join(ROOT, "scratch", "config-sync"));
  });

  it("redirects config sync to the sandbox during a local benchmark", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    expect(sandbox.resolveConfigSyncRoot()).toBe(path.join(ROOT, "test-config-sync"));
  });

  it("blocks writes to live config/sync during a local benchmark", () => {
    // Regression guard: the config-promotion benchmark exported once per
    // iteration straight into config/sync, minting ~150 export_* folders in the
    // developer's project. The guard must fail closed, the sandbox must not.
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const target = typeof p === "string" ? p : p.toString();
      return target === PRIVATE_TS;
    });
    vi.stubEnv("BENCHMARK", "true");

    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "config", "sync", "export_global_1")),
    ).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "test-config-sync", "export_global_1")),
    ).not.toThrow();
  });

  it("blocks writes to live private.ts, database, collections, and .compiledCollections under automated test harnesses (including Playwright)", () => {
    vi.stubEnv("BENCHMARK", "");
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("TEST_MODE", "true");
    vi.stubEnv("PLAYWRIGHT_TEST", "1");

    // Live paths MUST throw
    expect(() => sandbox.assertLiveDataWriteAllowed(PRIVATE_TS)).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "config", "database", "sveltycms.sqlite")),
    ).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "config", "collections", "pages.ts")),
    ).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, ".compiledCollections", "pages.js")),
    ).toThrow(/SECURITY VIOLATION/);
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(
        path.join(ROOT, ".compiledCollections", ".compilation-manifest.json"),
      ),
    ).toThrow(/SECURITY VIOLATION/);

    // Isolated test paths MUST succeed
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "config", "private.test.ts")),
    ).not.toThrow();
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(
        path.join(ROOT, "config", "test-database", "sveltycms_test.sqlite"),
      ),
    ).not.toThrow();
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(path.join(ROOT, "config", "test-collections", "pages.ts")),
    ).not.toThrow();
    expect(() =>
      sandbox.assertLiveDataWriteAllowed(
        path.join(ROOT, ".compiledCollections", "test-collections", "pages.js"),
      ),
    ).not.toThrow();
  });
});

describe("benchmark isolation pre-flight", () => {
  it("refuses to run without an explicit DB name", () => {
    expect(() => sandbox.assertBenchmarkIsolation({}, ROOT)).toThrow(/DB_NAME is not set/);
  });

  it("rejects the live developer database name", () => {
    expect(() => sandbox.assertBenchmarkIsolation({ DB_NAME: "sveltycms" }, ROOT)).toThrow(
      /not an isolated test\/benchmark database/,
    );
  });

  it("accepts the isolated benchmark database names", () => {
    expect(() =>
      sandbox.assertBenchmarkIsolation({ DB_NAME: "benchmark_shared" }, ROOT),
    ).not.toThrow();
    expect(() =>
      sandbox.assertBenchmarkIsolation({ DB_NAME: "sveltycms_test" }, ROOT),
    ).not.toThrow();
  });

  it("rejects media and Config-Sync roots inside the live trees", () => {
    expect(() =>
      sandbox.assertBenchmarkIsolation(
        { DB_NAME: "benchmark_shared", MEDIA_FOLDER: path.join(ROOT, "mediaFolder") },
        ROOT,
      ),
    ).toThrow(/MEDIA_FOLDER/);

    expect(() =>
      sandbox.assertBenchmarkIsolation(
        { DB_NAME: "benchmark_shared", MEDIA_FOLDER: path.join(ROOT, "media", "global") },
        ROOT,
      ),
    ).toThrow(/MEDIA_FOLDER/);

    expect(() =>
      sandbox.assertBenchmarkIsolation(
        {
          DB_NAME: "benchmark_shared",
          SVELTY_CONFIG_SYNC_DIR: path.join(ROOT, "config", "sync"),
        },
        ROOT,
      ),
    ).toThrow(/SVELTY_CONFIG_SYNC_DIR/);
  });

  it("rejects a path-shaped SQLite host that points at the live database directory", () => {
    expect(() =>
      sandbox.assertBenchmarkIsolation(
        { DB_NAME: "benchmark_shared", DB_HOST: path.join(ROOT, "config", "database") },
        ROOT,
      ),
    ).toThrow(/DB_HOST/);
  });

  it("accepts the sandbox roots the harness supplies", () => {
    expect(() =>
      sandbox.assertBenchmarkIsolation(
        {
          DB_NAME: "benchmark_shared",
          MEDIA_FOLDER: sandbox.getLocalSandboxMediaRoot(),
          SVELTY_CONFIG_SYNC_DIR: sandbox.getLocalSandboxConfigSyncRoot(),
          DB_HOST: "127.0.0.1",
        },
        ROOT,
      ),
    ).not.toThrow();
  });
});
