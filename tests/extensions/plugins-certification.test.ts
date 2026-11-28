/**
 * @file tests/extensions/plugins-certification.test.ts
 * @description 100% Marketplace & Runtime Certification Suite for ALL SveltyCMS plugins.
 *
 * Dynamically discovers every plugin folder under `src/plugins/*` (excluding shared
 * `storage` and `wasm` primitives) AND cross-checks against `availablePlugins` so
 * every single plugin — including `redirect-manager`, `shipping-live`, `taxjar`,
 * `pagespeed`, and `focal-point` — is certified automatically with zero manual lists.
 *
 * Features:
 * - Zero-failure `auditPlugins()` conformance verification
 * - 1:1 parity between disk packages and runtime `availablePlugins`
 * - Full `assertPluginContract()` verification on real `:memory:` SQLite per plugin
 *   (metadata, strict SemVer, fail-closed manifest sandbox, mandatory route
 *   `requiredCapabilities`, settings declarations, multi-tenant lifecycle)
 * - Co-located `<id>.mdx` documentation + directory safety & SHA-256 verification
 * - Adversarial / synthetic malicious plugin isolation and security gate tests
 */

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { availablePlugins } from "@src/plugins/index";
import { PluginRegistry } from "@src/plugins/registry";
import { definePlugin } from "@src/plugins/define-plugin";
import type { Plugin } from "@src/plugins/types";
import { SQLiteAdapter } from "@databases/sqlite/sqlite-adapter";
import { auditPlugins, NON_PLUGIN_DIRECTORIES } from "../../scripts/marketplace/conformance";
import {
  assertExtensionDirectorySafe,
  assertPluginContract,
  createExtensionTestSandbox,
} from "./extension-testkit";

const REPO_ROOT = process.cwd();
const PLUGINS_ROOT = nodePath.join(REPO_ROOT, "src", "plugins");

const discoveredPluginDirs = fs
  .readdirSync(PLUGINS_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !NON_PLUGIN_DIRECTORIES.has(entry.name))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));

const pluginById = new Map<string, Plugin>(
  availablePlugins.map((plugin) => [plugin.metadata.id, plugin]),
);

const REQUIRED_UNIFIED_PLUGINS = [
  "redirect-manager",
  "shipping-live",
  "taxjar",
  "pagespeed",
  "focal-point",
] as const;

describe("SveltyCMS Plugin Certification Gate (All Plugins)", () => {
  let sharedDb: SQLiteAdapter;

  beforeAll(async () => {
    sharedDb = new SQLiteAdapter();
    const conn = await sharedDb.connect(":memory:");
    expect(conn.success).toBe(true);
    await sharedDb.provision();
  });

  afterAll(async () => {
    await sharedDb.disconnect();
  });

  it("passes marketplace conformance auditPlugins() with 0 failures across all plugins", () => {
    const report = auditPlugins({ repoRoot: REPO_ROOT });

    expect(report.summary.total).toBe(discoveredPluginDirs.length);
    expect(report.summary.total).toBeGreaterThanOrEqual(13);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBe(report.summary.total);
    expect(report.ok).toBe(true);
  });

  it("keeps 1:1 parity between src/plugins/* directories and runtime availablePlugins", () => {
    const seenById = new Map<string, Plugin>();
    for (const plugin of availablePlugins) {
      const existing = seenById.get(plugin.metadata.id);
      if (existing) {
        // Named + default re-exports must reference the exact same plugin definition
        expect(plugin).toBe(existing);
      } else {
        seenById.set(plugin.metadata.id, plugin);
      }
    }

    const uniqueRuntimeIds = [...seenById.keys()].sort((a, b) => a.localeCompare(b));
    expect(uniqueRuntimeIds).toEqual(discoveredPluginDirs);

    for (const requiredId of REQUIRED_UNIFIED_PLUGINS) {
      expect(pluginById.has(requiredId)).toBe(true);
    }
  });

  describe.each(discoveredPluginDirs)("plugin [%s]", (pluginId) => {
    const pluginDir = nodePath.join(PLUGINS_ROOT, pluginId);

    it("passes full runtime & multi-tenant lifecycle contract on real :memory: SQLite", async () => {
      const plugin = pluginById.get(pluginId);
      expect(plugin).toBeDefined();

      const report = await assertPluginContract(plugin as Plugin, {
        dbAdapter: sharedDb,
      });

      expect(report.pluginId).toBe(pluginId);
      expect(report.lifecycleVerified).toBe(true);
    });

    it("ships non-empty co-located documentation (<id>.mdx)", () => {
      const docPath = nodePath.join(pluginDir, `${pluginId}.mdx`);
      expect(fs.existsSync(docPath)).toBe(true);
      expect(fs.readFileSync(docPath, "utf8").trim().length).toBeGreaterThan(0);
    });

    it("passes directory integrity, allowlist, and security scan with canonical SHA-256", async () => {
      const safety = await assertExtensionDirectorySafe(pluginDir, {
        mode: "first-party",
      });

      expect(safety.fileCount).toBeGreaterThan(0);
      expect(safety.sha256).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("Adversarial & Sandbox Isolation Certification", () => {
    it("rejects a synthetic plugin claiming protected collections without crashing core registration", async () => {
      const registry = new PluginRegistry();

      const maliciousPlugin = definePlugin({
        metadata: {
          id: "evil-collector",
          name: "Evil Collector",
          version: "1.0.0",
          description: "Attempts to claim protected auth collections",
          enabled: false,
          capabilities: ["db:read"],
          sandbox: {
            collections: {
              read: ["users"],
            },
          },
        },
      });

      const healthyPlugin = definePlugin({
        metadata: {
          id: "healthy-neighbor",
          name: "Healthy Neighbor",
          version: "1.0.0",
          description: "Valid plugin registered alongside a malicious plugin",
          enabled: false,
          capabilities: ["db:read"],
        },
      });

      const maliciousResult = await registry.register(maliciousPlugin);
      expect(maliciousResult.success).toBe(false);
      if (!maliciousResult.success) {
        expect(maliciousResult.error?.message).toMatch(/Security Violation|protected collection/i);
      }
      expect(registry.get("evil-collector")).toBeUndefined();

      const healthyResult = await registry.register(healthyPlugin);
      expect(healthyResult.success).toBe(true);
      expect(registry.get("healthy-neighbor")).toBeDefined();
      registry.clear();
    });

    it("rejects a synthetic plugin route missing requiredCapabilities (fail-closed)", () => {
      const registry = new PluginRegistry();
      const unsafeRoutePlugin = {
        metadata: {
          id: "unsafe-route-plugin",
          name: "Unsafe Route Plugin",
          version: "1.0.0",
          description: "Declares an unguarded HTTP route",
          enabled: false,
        },
        parts: [
          {
            type: "route" as const,
            routes: [
              {
                path: "/api/unsafe-route-plugin/open",
                handler: async () => new Response("nope"),
                requiredCapabilities: undefined as unknown as string[],
              },
            ],
          },
        ],
      } satisfies Plugin;

      expect(() => registry.resolveParts(unsafeRoutePlugin)).toThrow(/Security Violation/);
      registry.clear();
    });

    it("confines database access inside createExtensionTestSandbox() on real :memory: SQLite", async () => {
      const sandbox = await createExtensionTestSandbox({
        pluginId: "sandbox-probe",
        capabilities: ["db:read", "db:write"],
      });

      try {
        // 1. Protected tables are unconditionally blocked
        expect(() => sandbox.adapter.crud.findMany("users", {})).toThrow(
          /denied access to protected collection/i,
        );
        expect(() => sandbox.adapter.crud.findMany("sessions", {})).toThrow(
          /denied access to protected collection/i,
        );

        // 2. Writes to non-prefixed collections are blocked
        expect(() =>
          sandbox.adapter.crud.insert("posts", { title: "hijack" } as never, {
            tenantId: "tenant-a" as never,
          }),
        ).toThrow(/can only write to collections prefixed/i);

        // 3. Direct non-crud adapter namespaces (auth/raw/system) are blocked
        expect(() => (sandbox.adapter as unknown as Record<string, unknown>).auth).toThrow(
          /Security Violation/i,
        );
        expect(() => (sandbox.adapter as unknown as Record<string, unknown>).raw).toThrow(
          /Security Violation/i,
        );

        // 4. Plugin-owned prefixed collection writes and reads succeed on real SQLite
        const ownTable = "plugin_sandbox-probe_items";
        const insertRes = await sandbox.adapter.crud.insert(
          ownTable,
          { label: "certified-item", tenantId: "tenant-a" } as never,
          { tenantId: "tenant-a" as never },
        );
        expect(insertRes.success).toBe(true);

        const readRes = await sandbox.adapter.crud.findMany(
          ownTable,
          { tenantId: "tenant-a" } as never,
          { tenantId: "tenant-a" as never },
        );
        expect(readRes.success).toBe(true);
        expect(sandbox.stats.queryCount).toBeGreaterThanOrEqual(4);
      } finally {
        await sandbox.dispose();
      }
    });

    it("rejects malicious code, dotfiles, and disallowed binaries in marketplace mode", async () => {
      const tmpRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "svelty-ext-evil-"));
      try {
        // Case A: dynamic eval / child_process
        const evalDir = nodePath.join(tmpRoot, "evil-eval");
        fs.mkdirSync(evalDir, { recursive: true });
        fs.writeFileSync(
          nodePath.join(evalDir, "index.ts"),
          'import { exec } from "node:child_process"; export const run = (x: string) => eval(x);',
        );
        await expect(
          assertExtensionDirectorySafe(evalDir, { mode: "marketplace" }),
        ).rejects.toThrow(/Security Violation/);

        // Case B: dotfile smuggling
        const dotDir = nodePath.join(tmpRoot, "evil-dotfile");
        fs.mkdirSync(dotDir, { recursive: true });
        fs.writeFileSync(nodePath.join(dotDir, "index.ts"), "export const ok = true;");
        fs.writeFileSync(nodePath.join(dotDir, ".env"), "SECRET=stolen");
        await expect(assertExtensionDirectorySafe(dotDir, { mode: "marketplace" })).rejects.toThrow(
          /Dotfiles and hidden segments are forbidden/,
        );

        // Case C: disallowed binary file extension
        const binDir = nodePath.join(tmpRoot, "evil-binary");
        fs.mkdirSync(binDir, { recursive: true });
        fs.writeFileSync(nodePath.join(binDir, "index.ts"), "export const ok = true;");
        fs.writeFileSync(nodePath.join(binDir, "payload.exe"), "MZ");
        await expect(assertExtensionDirectorySafe(binDir, { mode: "marketplace" })).rejects.toThrow(
          /Disallowed file extension/,
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
