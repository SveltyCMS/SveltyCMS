/**
 * @file tests/unit/scripts/probe-production-contract.test.ts
 * @description Pure-helper tests for the production-contract probe (no servers spawned).
 *
 * Features:
 * - CLI arg parsing + port validation
 * - CSPRNG secret generation and sandbox config rendering (seed vs production)
 * - Server env builders: seed carries TEST_MODE; production strips all harness flags
 * - Exact HTTP contract evaluators for /api/testing, /api/setup, 401, redirects, 429
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHasTestingHarness,
  buildProductionServerEnv,
  buildSeedServerEnv,
  createProbeSecrets,
  createSandboxDirs,
  DEFAULT_PROBE_DB_NAME,
  DEFAULT_PROBE_PORT,
  evaluateProtectedApiUnauthorized,
  evaluateRateLimitControl,
  evaluateRateLimitRejection,
  evaluateRedirect,
  evaluateSetupRefusal,
  evaluateTestingRefusal,
  findProductionEnvViolations,
  normalizeProbeResponse,
  parseProbeArgs,
  pickBaseEnv,
  PROBE_HARNESS_MARKER,
  RATE_LIMIT_LIMIT,
  RATE_LIMIT_WINDOW_MS,
  renderProbeConfig,
  type ProbeHttpObservation,
  type ProbeRuntimeInput,
} from "../../../scripts/probe/probe-production-contract";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runtimeInput(overrides: Partial<ProbeRuntimeInput> = {}): ProbeRuntimeInput {
  const secrets = createProbeSecrets();
  return {
    parentEnv: {
      PATH: "/usr/bin",
      HOME: "/home/probe",
    },
    port: "4176",
    sandboxDir: join(tmpdir(), "svelty-probe-sandbox"),
    dbName: DEFAULT_PROBE_DB_NAME,
    secrets,
    ...overrides,
  };
}

function obs(
  status: number,
  headers: Record<string, string>,
  body?: unknown,
  rawText?: string,
): ProbeHttpObservation {
  const text = rawText ?? (body === undefined ? "" : JSON.stringify(body));
  return {
    status,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    text,
    json: body ?? null,
  };
}

describe("probe-production-contract — args", () => {
  it("defaults to port 4176 and builds only when --skip-build is absent", () => {
    expect(parseProbeArgs([], {})).toEqual({
      skipBuild: false,
      help: false,
      port: DEFAULT_PROBE_PORT,
    });
    expect(parseProbeArgs(["--skip-build"], {})).toEqual({
      skipBuild: true,
      help: false,
      port: DEFAULT_PROBE_PORT,
    });
  });

  it("honors PROBE_PORT and --port forms", () => {
    expect(parseProbeArgs(["--skip-build"], { PROBE_PORT: "4180" }).port).toBe("4180");
    expect(parseProbeArgs(["--port", "4181"], {}).port).toBe("4181");
    expect(parseProbeArgs(["--port=4182"], {}).port).toBe("4182");
    expect(parseProbeArgs(["--port", "4181"], { PROBE_PORT: "4180" }).port).toBe("4181");
    expect(parseProbeArgs(["--help"], {}).help).toBe(true);
  });

  it("fails closed on unknown/incomplete/invalid args", () => {
    expect(() => parseProbeArgs(["--bogus"], {})).toThrow(/Unknown argument/);
    expect(() => parseProbeArgs(["--port"], {})).toThrow(/requires a value/);
    expect(() => parseProbeArgs(["--port=abc"], {})).toThrow(/Invalid probe port/);
    expect(() => parseProbeArgs(["--port=70000"], {})).toThrow(/Invalid probe port/);
  });
});

describe("probe-production-contract — secrets and config", () => {
  it("generates distinct CSPRNG secrets and a policy-compliant admin password", () => {
    const a = createProbeSecrets();
    const b = createProbeSecrets();

    for (const value of [a.jwtSecretKey, a.encryptionKey, a.rateLimitSecret, a.testApiSecret]) {
      expect(value.length).toBeGreaterThanOrEqual(32);
    }
    expect(a.jwtSecretKey).not.toBe(a.encryptionKey);
    expect(a.rateLimitSecret).not.toBe(a.jwtSecretKey);
    expect(a.jwtSecretKey).not.toBe(b.jwtSecretKey);

    expect(a.adminPassword.length).toBeGreaterThanOrEqual(8);
    expect(a.adminPassword).toMatch(/[A-Z]/);
    expect(a.adminPassword).toMatch(/[a-z]/);
    expect(a.adminPassword).toMatch(/\d/);
    expect(a.adminPassword).toMatch(/[^A-Za-z0-9]/);
  });

  it("renders seed config with TEST_API_SECRET and production config without it", () => {
    const secrets = createProbeSecrets();
    const input = {
      dbName: DEFAULT_PROBE_DB_NAME,
      dbHost: "127.0.0.1",
      jwtSecretKey: secrets.jwtSecretKey,
      encryptionKey: secrets.encryptionKey,
      previewSecret: secrets.previewSecret,
      hostProd: "http://127.0.0.1:4176",
      passwordMinLength: 8,
      testApiSecret: secrets.testApiSecret,
    };

    const seed = renderProbeConfig(input, "seed");
    const production = renderProbeConfig(input, "production");

    expect(seed).toContain("@file config/private.test.ts");
    expect(seed).toContain("TEST_API_SECRET:");
    expect(seed).toContain(secrets.testApiSecret);
    expect(seed.length).toBeGreaterThan(100);

    expect(production).toContain("@file config/private.ts");
    expect(production).not.toContain("TEST_API_SECRET");
    expect(production).not.toContain(secrets.testApiSecret);
    expect(production).not.toContain("TEST_MODE");
    expect(production).toContain(DEFAULT_PROBE_DB_NAME);
    expect(production.length).toBeGreaterThan(100);
  });
});

describe("probe-production-contract — env builders", () => {
  it("parent env allowlist drops harness and unrelated variables", () => {
    const env = pickBaseEnv({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      TEST_MODE: "true",
      PLAYWRIGHT_TEST: "true",
      COMPILE_ALL_ADAPTERS: "true",
      TEST_API_SECRET: "leaked",
      DB_NAME: "live-db",
      RANDOM_THING: "nope",
    });
    expect(env).toEqual({ PATH: "/usr/bin", SystemRoot: "C:\\Windows" });
  });

  it("seed env enables TEST_MODE only in the seeding phase", () => {
    const input = runtimeInput();
    const seed = buildSeedServerEnv(input);

    expect(seed.NODE_ENV).toBe("test");
    expect(seed.TEST_MODE).toBe("true");
    expect(seed.TEST_API_SECRET).toBe(input.secrets.testApiSecret);
    expect(seed.DB_NAME).toBe(DEFAULT_PROBE_DB_NAME);
    expect(seed.MEDIA_FOLDER.startsWith(input.sandboxDir)).toBe(true);
    expect(seed.SVELTY_CONFIG_SYNC_DIR.startsWith(input.sandboxDir)).toBe(true);
  });

  it("production env is production-safe and pins low rate limits deterministically", () => {
    const input = runtimeInput();
    const seed = buildSeedServerEnv(input);
    const production = buildProductionServerEnv(input);

    expect(findProductionEnvViolations(production)).toEqual([]);
    expect(production.NODE_ENV).toBe("production");
    expect(production.DB_NAME).toBe(seed.DB_NAME);
    expect(production.JWT_SECRET_KEY).toBe(seed.JWT_SECRET_KEY);
    expect(production.ENCRYPTION_KEY).toBe(seed.ENCRYPTION_KEY);
    expect(production.RATE_LIMIT_SECRET).not.toBe(production.JWT_SECRET_KEY);
    expect(production.RATE_LIMIT_MAX_REQUESTS).toBe(String(RATE_LIMIT_LIMIT));
    expect(production.RATE_LIMIT_WINDOW_MS).toBe(String(RATE_LIMIT_WINDOW_MS));
    expect(production.RATE_PRESSURE_POLL_MS).toBe("600000");
    expect(production.RATE_PRESSURE_USE_LOADAVG).toBe("0");
    expect(production.RATE_PRESSURE_CPU_THRESHOLD).toBe("0.99");
    expect(production.RATE_PRESSURE_RAM_THRESHOLD).toBe("0.99");
    expect(production.MEDIA_FOLDER.startsWith(input.sandboxDir)).toBe(true);
    expect(production.SVELTY_CONFIG_SYNC_DIR.startsWith(input.sandboxDir)).toBe(true);

    for (const key of [
      "TEST_MODE",
      "VITE_TEST_MODE",
      "PLAYWRIGHT_TEST",
      "COMPILE_ALL_ADAPTERS",
      "BENCHMARK",
      "TEST_API_SECRET",
      "ALLOW_TEST_MODE_IN_PROD",
      "SKIP_GATEKEEPER",
    ]) {
      expect(production[key]).toBeUndefined();
    }
  });

  it("detects production env violations", () => {
    expect(
      findProductionEnvViolations({
        NODE_ENV: "test",
        TEST_MODE: "true",
        TEST_API_SECRET: "secret",
        PLAYWRIGHT_TEST: "true",
      }),
    ).toEqual([
      "NODE_ENV must be production",
      "TEST_MODE must not be set",
      "PLAYWRIGHT_TEST must not be set",
      "TEST_API_SECRET must not be set",
    ]);
  });
});

describe("probe-production-contract — HTTP contract evaluators", () => {
  it("accepts the exact /api/testing refusal and rejects drift", () => {
    const good = obs(
      401,
      { "content-type": "application/json" },
      { success: false, message: "Authentication required", code: "UNAUTHORIZED" },
    );
    expect(evaluateTestingRefusal(good)).toEqual([]);
    expect(evaluateTestingRefusal({ ...good, status: 403 }).length).toBeGreaterThan(0);
    expect(
      evaluateTestingRefusal(
        obs(
          401,
          { "content-type": "application/json" },
          { success: false, code: "TESTING_DISABLED_PRODUCTION" },
        ),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("accepts the exact /api/setup refusal and the 401 envelope", () => {
    const setup = obs(
      403,
      { "content-type": "application/json" },
      { success: false, message: "Setup already complete", code: "SETUP_ALREADY_COMPLETE" },
    );
    expect(evaluateSetupRefusal(setup)).toEqual([]);
    expect(evaluateSetupRefusal({ ...setup, status: 503 }).length).toBeGreaterThan(0);

    const unauthorized = obs(
      401,
      { "content-type": "application/json" },
      { success: false, message: "Unauthorized", code: "UNAUTHORIZED" },
    );
    expect(evaluateProtectedApiUnauthorized(unauthorized)).toEqual([]);
    expect(
      evaluateProtectedApiUnauthorized({ ...unauthorized, status: 403 }).length,
    ).toBeGreaterThan(0);
  });

  it("pins redirects to exact status + Location + empty body", () => {
    expect(evaluateRedirect(obs(302, { location: "/" }), "/")).toEqual([]);
    expect(evaluateRedirect(obs(302, { location: "/login" }), "/login")).toEqual([]);
    expect(evaluateRedirect(obs(303, { location: "/login" }), "/login").length).toBeGreaterThan(0);
    expect(evaluateRedirect(obs(302, { location: "/setup" }), "/login").length).toBeGreaterThan(0);
    expect(
      evaluateRedirect(obs(302, { location: "/login" }, undefined, "<html>"), "/login").length,
    ).toBeGreaterThan(0);
  });

  it("validates the rate-limit control response", () => {
    const control = obs(
      401,
      {
        "content-type": "application/json",
        "x-ratelimit-limit": "5",
        "x-ratelimit-remaining": "2",
        "x-ratelimit-reset": "0",
        "x-ratelimit-lane": "default",
      },
      { success: false, message: "Invalid credentials", code: "INTERNAL_ERROR" },
    );
    expect(evaluateRateLimitControl(control)).toEqual([]);
    expect(evaluateRateLimitControl({ ...control, status: 429 }).length).toBeGreaterThan(0);
    expect(
      evaluateRateLimitControl({
        ...control,
        headers: { ...control.headers, "x-ratelimit-remaining": "9" },
      }).length,
    ).toBeGreaterThan(0);
    const missing = { ...control, headers: { ...control.headers } };
    delete missing.headers["x-ratelimit-limit"];
    expect(evaluateRateLimitControl(missing).length).toBeGreaterThan(0);
  });

  it("validates the 429 contract: status, Retry-After, x-ratelimit-* and exact envelope", () => {
    const rejected = obs(
      429,
      {
        "content-type": "application/json",
        "retry-after": "12",
        "x-ratelimit-limit": "5",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "12",
        "x-ratelimit-lane": "default",
        "x-ratelimit-scope": "ip",
      },
      {
        success: false,
        error: "Too Many Requests",
        code: "RATE_LIMITED",
        retryAfter: 12,
        lane: "default",
        scope: "ip",
      },
    );
    expect(evaluateRateLimitRejection(rejected)).toEqual([]);

    expect(evaluateRateLimitRejection({ ...rejected, status: 403 }).length).toBeGreaterThan(0);

    const missingRetry = {
      ...rejected,
      headers: { ...rejected.headers },
    };
    delete missingRetry.headers["retry-after"];
    expect(evaluateRateLimitRejection(missingRetry).length).toBeGreaterThan(0);

    expect(
      evaluateRateLimitRejection({
        ...rejected,
        headers: { ...rejected.headers, "retry-after": "0" },
      }).length,
    ).toBeGreaterThan(0);

    expect(
      evaluateRateLimitRejection({
        ...rejected,
        json: { ...(rejected.json as Record<string, unknown>), code: "THROTTLED" },
        text: "",
      }).length,
    ).toBeGreaterThan(0);

    expect(
      evaluateRateLimitRejection({
        ...rejected,
        json: { ...(rejected.json as Record<string, unknown>), extra: true },
      }).length,
    ).toBeGreaterThan(0);
  });

  it("normalizes fetch responses deterministically", () => {
    const res = new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: { "Content-Type": "application/json", "X-Custom": "A" },
    });
    const normalized = normalizeProbeResponse(res, '{"ok":true}');
    expect(normalized.status).toBe(201);
    expect(normalized.headers["content-type"]).toBe("application/json");
    expect(normalized.headers["x-custom"]).toBe("A");
    expect(normalized.json).toEqual({ ok: true });

    const nonJson = normalizeProbeResponse(new Response("plain"), "plain");
    expect(nonJson.json).toBeNull();
    expect(nonJson.text).toBe("plain");
  });
});

describe("probe-production-contract — sandbox and build detection", () => {
  it("creates the sandbox layout under the given root only", () => {
    const dir = makeTempDir("svelty-probe-layout-");
    createSandboxDirs(dir);
    for (const relative of [
      "config/test-database",
      "config/test-collections",
      "config/collections",
      ".compiledCollections/test-collections",
      "media",
      "config-sync",
    ]) {
      expect(() => writeFileSync(join(dir, relative, ".keep"), "ok")).not.toThrow();
    }
  });

  it("detects the testing handler marker in build/server chunks", () => {
    const root = makeTempDir("svelty-probe-build-");
    expect(buildHasTestingHarness(root)).toBe(false);

    const chunks = join(root, "build", "server", "chunks");
    mkdirSync(chunks, { recursive: true });
    writeFileSync(
      join(chunks, "testing.js"),
      `console.log(${JSON.stringify(PROBE_HARNESS_MARKER)});`,
    );
    expect(buildHasTestingHarness(root)).toBe(true);
  });
});
