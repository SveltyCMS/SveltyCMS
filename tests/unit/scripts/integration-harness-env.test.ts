/**
 * @file tests/unit/scripts/integration-harness-env.test.ts
 * @description Guard: the integration harness never leaks DEMO / MULTI_TENANT
 * from the operator's shell into the generated test config or the preview/test
 * process env. Demo mode must stay pinned off, and MULTI_TENANT must normalize
 * to a deterministic "true"/"false" regardless of casing or leftover env.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildIntegrationServerEnv,
  createIntegrationContext,
  resetPinnedIntegrationSecrets,
  writePrivateTestConfig,
} from "../../../scripts/runs/integration-harness.ts";

describe("integration harness env leakage", () => {
  const prev: Record<string, string | undefined> = {};
  let tmpRoot: string;

  const snapshot = (names: string[]) => {
    for (const n of names) prev[n] = process.env[n];
  };
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  beforeEach(() => {
    resetPinnedIntegrationSecrets();
    snapshot([
      "DEMO",
      "MULTI_TENANT",
      "DB_TYPE",
      "DB_NAME",
      "USE_REDIS",
      "REDIS_HOST",
      "REDIS_PORT",
      "REDIS_URL",
    ]);
    delete process.env.DB_TYPE;
    delete process.env.DB_NAME;
    tmpRoot = mkdtempSync(join(tmpdir(), "svelty-int-env-"));
  });

  afterEach(() => {
    resetPinnedIntegrationSecrets();
    restore();
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("pins DEMO off in the server env even when the caller has DEMO=true", () => {
    process.env.DEMO = "true";
    const ctx = createIntegrationContext(tmpRoot, { dbType: "sqlite" });
    const env = buildIntegrationServerEnv(ctx);
    expect(env.DEMO).toBe("false");
  });

  it("writes DEMO: false into private.test.ts even when the caller has DEMO=true", () => {
    process.env.DEMO = "true";
    const ctx = createIntegrationContext(tmpRoot, { dbType: "sqlite" });
    writePrivateTestConfig(ctx);
    const file = readFileSync(join(tmpRoot, "config", "private.test.ts"), "utf8");
    expect(file).toMatch(/\bDEMO\s*:\s*false\b/);
    expect(file).not.toMatch(/\bDEMO\s*:\s*true\b/);
  });

  it("normalizes MULTI_TENANT to a deterministic string and mirrors it into the config", () => {
    process.env.MULTI_TENANT = "true";
    const ctx = createIntegrationContext(tmpRoot, { dbType: "sqlite" });
    const env = buildIntegrationServerEnv(ctx);
    expect(env.MULTI_TENANT).toBe("true");

    writePrivateTestConfig(ctx);
    const file = readFileSync(join(tmpRoot, "config", "private.test.ts"), "utf8");
    expect(file).toMatch(/\bMULTI_TENANT\s*:\s*true\b/);
  });

  it('treats any non-"true" MULTI_TENANT value as false', () => {
    process.env.MULTI_TENANT = "1";
    const ctx = createIntegrationContext(tmpRoot, { dbType: "sqlite" });
    const env = buildIntegrationServerEnv(ctx);
    expect(env.MULTI_TENANT).toBe("false");
  });
});
