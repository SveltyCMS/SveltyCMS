/**
 * @file tests/unit/scripts/integration-harness.test.ts
 * @description Guards for the integration harness cleanup sweep and environment:
 *
 * Cleanup: `cleanupTestArtifacts` sweeps harness-classified SQLite leftovers out
 * of the live `config/database/` folder while never touching live-named files,
 * and sweeps tenant-scoped `test-collections` directories (e.g.
 * `config/global/test-collections`) while never touching the sibling live
 * `collections` directories — the invariant that harness artifacts stay in
 * `test-*` roots.
 *
 * Env: the harness never leaks DEMO / MULTI_TENANT from the operator's shell
 * into the generated test config or the preview/test process env, and the
 * TEST_API_SECRET is resolved once and shared across private.test.ts content
 * and server/test process env (no dual generation).
 *
 * Features:
 * - DEMO stays pinned off and MULTI_TENANT normalizes to "true"/"false"
 * - Secret resolution is stable and `pinIntegrationSecrets()` writes env once
 * - Context, private.test.ts content and server env share one TEST_API_SECRET
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildIntegrationServerEnv,
  cleanupTestArtifacts,
  createIntegrationContext,
  DEFAULT_INTEGRATION_TEST_API_SECRET,
  getIntegrationTestApiSecret,
  pinIntegrationSecrets,
  resetPinnedIntegrationSecrets,
  resolveIntegrationSecrets,
  writePrivateTestConfig,
} from "../../../scripts/runs/integration-harness.ts";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
} from "./scripts-policy-test-fixtures";

describe("integration-harness-cleanup", () => {
  describe("integration harness cleanup — live folder protection", () => {
    let root: string;
    const liveDir = () => join(root, "config", "database");

    beforeEach(() => {
      root = createPolicyTempWorkspace("svelty-int-cleanup-");
      mkdirSync(liveDir(), { recursive: true });
      mkdirSync(join(root, "config", "test-database"), { recursive: true });
      writeFileSync(join(root, "config", "private.test.ts"), "export const privateEnv = {};\n");
    });

    afterEach(() => {
      cleanupPolicyTempWorkspaces();
    });

    it("removes harness DB shells (+ WAL sidecars) and keeps live-named files", () => {
      const harnessFiles = [
        "sveltycms_test.sqlite",
        "sveltycms_test.sqlite-wal",
        "sveltycms_test.sqlite-shm",
        "sveltycms_test",
        "sveltycms_test-wal",
        "sveltycms_test-shm",
        "e2e_auth_test.sqlite",
        "bench_parent.db",
      ];
      // Live-named/scratch files: classifier says "not a harness DB" — must survive.
      const protectedFiles = [
        "sveltycms.db",
        "sveltycms.db.sqlite",
        "probe_plainA.sqlite",
        "notes.txt",
      ];
      for (const f of [...harnessFiles, ...protectedFiles]) writeFileSync(join(liveDir(), f), "x");

      cleanupTestArtifacts(root);

      for (const f of harnessFiles) expect(existsSync(join(liveDir(), f)), f).toBe(false);
      for (const f of protectedFiles) expect(existsSync(join(liveDir(), f)), f).toBe(true);
      // Existing cleanup contract: generated config + test folders are removed.
      expect(existsSync(join(root, "config", "private.test.ts"))).toBe(false);
      expect(existsSync(join(root, "config", "test-database"))).toBe(false);
    });

    it("sweeps tenant-scoped test-collections dirs and keeps sibling live collections", () => {
      // Tenant-scoped test leftovers: builder category dirs created by the
      // content-nodes contract suite under the `global` tenant.
      mkdirSync(join(root, "config", "global", "test-collections", "contract-gui-x"), {
        recursive: true,
      });
      writeFileSync(
        join(root, "config", "global", "test-collections", "contract-gui-x", "schema.ts"),
        "x",
      );
      // The sibling live dir of the same tenant must never be touched.
      mkdirSync(join(root, "config", "global", "collections", "live-category"), {
        recursive: true,
      });
      writeFileSync(
        join(root, "config", "global", "collections", "live-category", "posts.ts"),
        "live",
      );
      // Test tenants exercise the sweep across all config/* entries.
      mkdirSync(join(root, "config", "tenant-42", "test-collections", "bench-x"), {
        recursive: true,
      });
      mkdirSync(join(root, "config", "iso-tenant-a", "test-collections"), { recursive: true });
      mkdirSync(join(root, "config", "iso-tenant-b", "test-collections"), { recursive: true });
      // Empty live/customer tenant directories must NEVER be pruned even if they contain "tenant-"
      mkdirSync(join(root, "config", "customer-tenant-1"), { recursive: true });
      mkdirSync(join(root, "config", "tenant-prod"), { recursive: true });

      cleanupTestArtifacts(root);

      expect(existsSync(join(root, "config", "global", "test-collections"))).toBe(false);
      expect(existsSync(join(root, "config", "tenant-42"))).toBe(false);
      expect(existsSync(join(root, "config", "iso-tenant-a"))).toBe(false);
      expect(existsSync(join(root, "config", "iso-tenant-b"))).toBe(false);
      expect(existsSync(join(root, "config", "customer-tenant-1"))).toBe(true);
      expect(existsSync(join(root, "config", "tenant-prod"))).toBe(true);
      expect(
        existsSync(join(root, "config", "global", "collections", "live-category", "posts.ts")),
      ).toBe(true);
    });

    it("sweeps legacy test-tenant compiled dirs and keeps live compiled output", () => {
      const compiled = join(root, ".compiledCollections");
      mkdirSync(join(compiled, "iso-tenant-a"), { recursive: true });
      writeFileSync(join(compiled, "iso-tenant-a", "x.js"), "x");
      mkdirSync(join(compiled, "contract-gui-x"), { recursive: true });
      mkdirSync(join(compiled, "live-tenant"), { recursive: true });
      writeFileSync(join(compiled, "live-tenant", "posts.js"), "live");
      writeFileSync(join(compiled, "pages.js"), "live");
      writeFileSync(join(compiled, ".compilation-manifest.json"), "{}");

      cleanupTestArtifacts(root);

      expect(existsSync(join(compiled, "iso-tenant-a"))).toBe(false);
      expect(existsSync(join(compiled, "contract-gui-x"))).toBe(false);
      expect(existsSync(join(compiled, "live-tenant", "posts.js"))).toBe(true);
      expect(existsSync(join(compiled, "pages.js"))).toBe(true);
      expect(existsSync(join(compiled, ".compilation-manifest.json"))).toBe(true);
    });
  });
});

describe("integration-harness-env", () => {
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
      tmpRoot = createPolicyTempWorkspace("svelty-int-env-");
    });

    afterEach(() => {
      resetPinnedIntegrationSecrets();
      restore();
      cleanupPolicyTempWorkspaces();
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

  describe("integration secret pin (single-adapter HTTP)", () => {
    const prev = {
      TEST_API_SECRET: process.env.TEST_API_SECRET,
      JWT_SECRET_KEY: process.env.JWT_SECRET_KEY,
      ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
      ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    };
    let tmpRoot: string;

    beforeEach(() => {
      resetPinnedIntegrationSecrets();
      delete process.env.TEST_API_SECRET;
      delete process.env.JWT_SECRET_KEY;
      delete process.env.ENCRYPTION_KEY;
      delete process.env.ADMIN_PASSWORD;
      tmpRoot = createPolicyTempWorkspace("svelty-int-secrets-");
    });

    afterEach(() => {
      resetPinnedIntegrationSecrets();
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      cleanupPolicyTempWorkspaces();
    });

    it("resolveIntegrationSecrets is stable across calls (no second random)", () => {
      const a = resolveIntegrationSecrets();
      const b = resolveIntegrationSecrets();
      // First call does not pin until pinIntegrationSecrets / createIntegrationContext
      expect(a.testApiSecret).toBe(DEFAULT_INTEGRATION_TEST_API_SECRET);
      expect(b.testApiSecret).toBe(a.testApiSecret);
    });

    it("pinIntegrationSecrets writes process.env once and ignores later regeneration", () => {
      const first = pinIntegrationSecrets();
      expect(process.env.TEST_API_SECRET).toBe(first.testApiSecret);

      process.env.TEST_API_SECRET = "SHOULD-NOT-WIN";
      const second = pinIntegrationSecrets();
      expect(second.testApiSecret).toBe(first.testApiSecret);
      expect(process.env.TEST_API_SECRET).toBe(first.testApiSecret);
    });

    it("createIntegrationContext + writePrivateTestConfig + serverEnv share one secret", () => {
      process.env.TEST_API_SECRET = "integration-secret-from-ci";
      const ctx = createIntegrationContext(tmpRoot, { dbType: "sqlite" });

      expect(ctx.secrets.testApiSecret).toBe("integration-secret-from-ci");
      expect(process.env.TEST_API_SECRET).toBe("integration-secret-from-ci");
      expect(getIntegrationTestApiSecret()).toBe("integration-secret-from-ci");

      writePrivateTestConfig(ctx);
      const file = readFileSync(join(tmpRoot, "config", "private.test.ts"), "utf8");
      expect(file).toContain('TEST_API_SECRET: "integration-secret-from-ci"');

      const env = buildIntegrationServerEnv(ctx);
      expect(env.TEST_API_SECRET).toBe("integration-secret-from-ci");
      expect(env.TEST_API_SECRET).toBe(ctx.secrets.testApiSecret);
    });

    it("default secret matches integration test helper fallback", () => {
      const ctx = createIntegrationContext(tmpRoot);
      expect(ctx.secrets.testApiSecret).toBe(DEFAULT_INTEGRATION_TEST_API_SECRET);
      const env = buildIntegrationServerEnv(ctx);
      expect(env.TEST_API_SECRET).toBe(DEFAULT_INTEGRATION_TEST_API_SECRET);
    });
  });
});
