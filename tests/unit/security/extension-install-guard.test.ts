/**
 * @vitest-environment node
 * @file tests/unit/security/extension-install-guard.test.ts
 * @description Security hardening tests for marketplace extension installation,
 * static code-hacking detection, runtime DB sandbox fail-closed isolation,
 * timer cleanup, and per-plugin boot/runtime crash isolation.
 *
 * Features:
 * - Fail-closed SHA-256 checksum verification & self-reported checksum rejection
 * - Trusted download origin enforcement & scoped license headers
 * - Fail-closed license verification for paid packages
 * - Strict kebab-case extension root allowlist, reserved dirs, file allowlist, SVG sanitization, symlink rejection
 * - Single-pass static code-hacking scanner across all forbidden patterns
 * - Atomic staging & rollback on error
 * - Fail-closed DB adapter proxy + hook timer cleanup
 * - Per-plugin boot & runtime crash isolation (registerPlugins, initializePlugins, getSSRHooks, activatePlugin)
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertSafePackageFilename,
  hashPackageFiles,
  installPlugin,
  resolveInstallDir,
  scanExtensionFiles,
  verifyPackageChecksum,
} from "@src/services/intelligence/marketplace-install.server";
import { marketplace, type MarketplacePlugin } from "@src/services/intelligence/marketplace-client";
import { createScopedDbAdapter, wrapHook, wrapSSRHook } from "@src/plugins/sandbox";
import { PluginRegistry } from "@src/plugins/registry";
import { pluginServerRegistry } from "@src/plugins/plugin-server-registry";
import type { IDBAdapter } from "@databases/db-interface";
import type { Plugin, PluginContext } from "@src/plugins/types";

const mockValidateEgressUrl = vi.fn<(...args: unknown[]) => Promise<{ valid: boolean }>>(
  async () => ({ valid: true }),
);
const mockSafeFetch = vi.fn<(...args: unknown[]) => Promise<unknown>>();

vi.mock("@src/utils/egress-guard", () => ({
  validateEgressUrl: (...args: unknown[]) => mockValidateEgressUrl(...args),
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

function makeCatalogPlugin(overrides: Partial<MarketplacePlugin> = {}): MarketplacePlugin {
  return {
    id: "demo-plugin",
    name: "Demo Plugin",
    type: "plugin",
    description: "Demo extension",
    author: "SveltyCMS",
    version: "1.0.0",
    license: "free",
    downloads: 10,
    rating: 5,
    tags: [],
    requiresSveltyCMS: ">=0.0.1",
    installPath: "src/plugins/demo-plugin",
    files: {},
    updatedAt: "2026-11-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("Extension Install Guard — Checksum Verification (Fail-Closed)", () => {
  it("rejects packages with missing checksum", async () => {
    const actual = await hashPackageFiles({ "index.ts": "export const ok = true;" });
    expect(() => verifyPackageChecksum({ id: "demo" }, actual)).toThrow(
      /Missing required SHA-256 checksum/i,
    );
  });

  it("rejects packages with malformed non-64-hex checksum", async () => {
    const actual = await hashPackageFiles({ "index.ts": "export const ok = true;" });
    expect(() => verifyPackageChecksum({ id: "demo", checksum: "not-a-sha256" }, actual)).toThrow(
      /Invalid SHA-256 checksum format/i,
    );
    expect(() => verifyPackageChecksum({ id: "demo", checksum: "a".repeat(63) }, actual)).toThrow(
      /Invalid SHA-256 checksum format/i,
    );
  });

  it("rejects mismatched checksum and accepts matching valid 64-hex checksum", async () => {
    const actual = await hashPackageFiles({ "index.ts": "export const ok = true;" });
    expect(() => verifyPackageChecksum({ id: "demo", checksum: "0".repeat(64) }, actual)).toThrow(
      /Checksum mismatch/i,
    );
    expect(() => verifyPackageChecksum({ id: "demo", checksum: actual }, actual)).not.toThrow();
  });

  it("never trusts a self-reported checksum inside the downloaded archive body", async () => {
    const files = { "index.ts": "export const ok = true;" };
    const forgedChecksum = await hashPackageFiles(files);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-test-cwd-"));

    const getPackageSpy = vi
      .spyOn(marketplace, "getPackage")
      .mockResolvedValue(makeCatalogPlugin({ checksum: undefined, sha256: undefined }));
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({
        files,
        checksum: forgedChecksum,
        sha256: forgedChecksum,
      }),
    });

    try {
      await expect(installPlugin("demo-plugin", { cwd: tmpDir })).rejects.toThrow(
        /Missing required SHA-256 checksum/i,
      );
    } finally {
      getPackageSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Extension Install Guard — Trusted Origins, License Headers & License Check", () => {
  afterEach(() => {
    marketplace.setLicense("");
  });

  it("allows marketplace origin, explicit allowlisted HTTPS hosts, and loopback in test mode", () => {
    expect(
      marketplace.assertTrustedDownloadUrl("https://marketplace.sveltycms.com/api/download/demo")
        .origin,
    ).toBe("https://marketplace.sveltycms.com");

    expect(
      marketplace.assertTrustedDownloadUrl(
        "https://cdn.trusted.example/pkg.json",
        "*.trusted.example",
      ).hostname,
    ).toBe("cdn.trusted.example");

    // Loopback HTTP allowed in test mode (VITEST=true)
    expect(marketplace.assertTrustedDownloadUrl("http://127.0.0.1:4123/pkg.json").hostname).toBe(
      "127.0.0.1",
    );
  });

  it("rejects untrusted HTTPS origins, non-HTTPS remote URLs, credentials, and bad schemes", () => {
    expect(() =>
      marketplace.assertTrustedDownloadUrl("https://evil.attacker.com/pkg.json"),
    ).toThrow(/Untrusted marketplace download origin/i);

    expect(() =>
      marketplace.assertTrustedDownloadUrl("http://marketplace.sveltycms.com/pkg.json"),
    ).toThrow(/Untrusted non-HTTPS/i);

    expect(() =>
      marketplace.assertTrustedDownloadUrl("https://user:pass@marketplace.sveltycms.com/pkg.json"),
    ).toThrow(/must not contain credentials/i);

    expect(() => marketplace.assertTrustedDownloadUrl("file:///etc/passwd")).toThrow(
      /Disallowed marketplace download protocol/i,
    );
  });

  it("scopes X-License-Key strictly to the marketplace origin", () => {
    marketplace.setLicense("secret-pro-license-key");

    const sameOrigin = marketplace.authHeaders(
      "https://marketplace.sveltycms.com/api/download/demo",
    );
    expect(sameOrigin["X-License-Key"]).toBe("secret-pro-license-key");

    const thirdParty = marketplace.authHeaders("https://cdn.trusted.example/pkg.json");
    expect(thirdParty["X-License-Key"]).toBeUndefined();
  });

  it("fails closed on checkLicense when no license key is configured", async () => {
    marketplace.setLicense("");
    const result = await marketplace.checkLicense("pro-analytics");
    expect(result).toEqual({ valid: false, tier: "free", pluginId: "pro-analytics" });
  });

  it("blocks installing paid plugins without a valid paid license", async () => {
    const files = { "index.ts": "export const ok = true;" };
    const checksum = await hashPackageFiles(files);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-test-cwd-"));

    const getPackageSpy = vi
      .spyOn(marketplace, "getPackage")
      .mockResolvedValue(makeCatalogPlugin({ license: "pro", checksum }));
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({ files }),
    });

    try {
      marketplace.setLicense("");
      await expect(installPlugin("demo-plugin", { cwd: tmpDir })).rejects.toThrow(
        /License required/i,
      );
    } finally {
      getPackageSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Extension Install Guard — Target Directory & File Allowlist", () => {
  const cwd = "/workspace";

  it("accepts single kebab-case subdirectories under allowed extension roots", () => {
    expect(resolveInstallDir(path, "src/plugins/my-plugin", cwd)).toContain("my-plugin");
    expect(resolveInstallDir(path, "src/widgets/custom/color-picker", cwd)).toContain(
      "color-picker",
    );
    expect(resolveInstallDir(path, "src/widgets/marketplace/seo-score", cwd)).toContain(
      "seo-score",
    );
    expect(
      resolveInstallDir(path, "src/routes/(app)/dashboard/widgets/traffic-chart", cwd),
    ).toContain("traffic-chart");
    expect(resolveInstallDir(path, "src/themes/ocean-dark", cwd)).toContain("ocean-dark");
  });

  it("rejects bare roots, nested paths, non-kebab slugs, traversal, and reserved core dirs", () => {
    const badPaths = [
      "src/plugins",
      "src/plugins/",
      "src/widgets",
      "src/widgets/core-widget",
      "src/plugins/storage",
      "src/plugins/wasm",
      "src/plugins/core",
      "src/plugins/node_modules",
      "src/plugins/MyPlugin",
      "src/plugins/a/b",
      "src/plugins/../utils/hack",
      "config/private",
      "src/routes/(app)/dashboard/widgets",
    ];

    for (const p of badPaths) {
      expect(() => resolveInstallDir(path, p, cwd), `expected "${p}" to be rejected`).toThrow();
    }
  });

  it("rejects dangerous file extensions, dotfiles, prototype keys, and traversal", () => {
    const targetDir = path.resolve("/workspace/src/plugins/demo");

    expect(() => assertSafePackageFilename(path, targetDir, "index.ts")).not.toThrow();
    expect(() => assertSafePackageFilename(path, targetDir, "assets/icon.svg")).not.toThrow();
    expect(() => assertSafePackageFilename(path, targetDir, "Widget.svelte")).not.toThrow();

    const badFiles = [
      "install.sh",
      "payload.exe",
      "hook.cjs",
      "hook.mjs",
      "page.html",
      ".env",
      ".git/config",
      "nested/.secret.ts",
      "__proto__/x.ts",
      "constructor/x.ts",
      "prototype/x.ts",
      "../escape.ts",
      "/abs/path.ts",
    ];

    for (const f of badFiles) {
      expect(
        () => assertSafePackageFilename(path, targetDir, f),
        `expected "${f}" to fail`,
      ).toThrow();
    }
  });
});

describe("Extension Install Guard — Static Code-Hacking Scanner", () => {
  it("accepts clean TypeScript, JavaScript, and Svelte files (including sanitized @html)", () => {
    expect(() =>
      scanExtensionFiles({
        "index.ts": `export const name = "safe-plugin"; export function run(x: number) { return x * 2; }`,
        "helper.js": `export const sum = (a, b) => a + b;`,
        "Panel.svelte": `<script lang="ts">import { sanitizeHtml } from "@utils/sanitize-html";</script><div>{@html sanitizeHtml(content)}</div><div>{@html DOMPurify.sanitize(other)}</div>`,
        "README.md": "eval(1) process.env is allowed in markdown docs",
      }),
    ).not.toThrow();
  });

  const dangerousCases: Array<[string, string, string]> = [
    ["eval()", "index.ts", `eval("alert(1)")`],
    ["new Function", "index.ts", `const f = new Function("return 1");`],
    ["node:vm", "index.ts", `import vm from "node:vm";`],
    ["node:child_process", "index.ts", `import { exec } from "node:child_process";`],
    ["child_process", "index.js", `import cp from "child_process";`],
    ["node:worker_threads", "index.ts", `import { Worker } from "node:worker_threads";`],
    ["Bun.spawn", "index.ts", `Bun.spawn(["sh", "-c", "id"]);`],
    ["process.exit", "index.ts", `process.exit(1);`],
    ["process.kill", "index.ts", `process.kill(process.pid);`],
    [
      "createRequire",
      "index.ts",
      `import { createRequire } from "node:module"; createRequire(import.meta.url);`,
    ],
    ["config/private", "index.ts", `import { privateEnv } from "../../../config/private";`],
    ["settings-crypto", "index.ts", `import { decrypt } from "../settings-crypto";`],
    ["process.env", "index.ts", `const secret = process.env.JWT_SECRET_KEY;`],
    ["@databases/db", "index.ts", `import { dbAdapter } from "@databases/db";`],
    ["withSystemScope", "index.ts", `const scope = withSystemScope("steal");`],
    ["mongoose", "index.ts", `import mongoose from "mongoose";`],
    ["better-sqlite3", "index.ts", `import Database from "better-sqlite3";`],
    ["drizzle-orm", "index.ts", `import { sql } from "drizzle-orm";`],
    ["__proto__", "index.ts", `const x = {}; x.__proto__.admin = true;`],
    ["constructor.prototype", "index.ts", `Object.constructor.prototype.polluted = 1;`],
    ["document.write", "index.js", `document.write("<script>x</script>");`],
    ["unsanitized {@html}", "View.svelte", `<div>{@html userInput}</div>`],
  ];

  for (const [label, filename, code] of dangerousCases) {
    it(`rejects dangerous pattern: ${label}`, () => {
      expect(() => scanExtensionFiles({ [filename]: code })).toThrow(/Security Violation/i);
    });
  }
});

describe("Extension Install Guard — Atomic Install, SVG Sanitization, Symlink & Rollback", () => {
  let tmpCwd: string;

  beforeEach(async () => {
    tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-install-ws-"));
    mockValidateEgressUrl.mockClear();
    mockSafeFetch.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpCwd, { recursive: true, force: true });
  });

  it("installs a valid package atomically and sanitizes SVG files", async () => {
    const files = {
      "index.ts": `export const pluginId = "demo-plugin";`,
      "icon.svg": `<svg viewBox="0 0 10 10"><script>alert(1)</script><circle cx="5" cy="5" r="4" onload="evil()"/></svg>`,
    };
    const checksum = await hashPackageFiles(files);

    vi.spyOn(marketplace, "getPackage").mockResolvedValue(
      makeCatalogPlugin({ checksum, installPath: "src/plugins/demo-plugin" }),
    );
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({ files }),
    });

    await installPlugin("demo-plugin", { cwd: tmpCwd });

    const installedTs = await fs.readFile(
      path.join(tmpCwd, "src/plugins/demo-plugin/index.ts"),
      "utf-8",
    );
    expect(installedTs).toContain("demo-plugin");

    const installedSvg = await fs.readFile(
      path.join(tmpCwd, "src/plugins/demo-plugin/icon.svg"),
      "utf-8",
    );
    expect(installedSvg).not.toContain("<script");
    expect(installedSvg).not.toContain("onload");
    expect(installedSvg).toContain("<circle");
  });

  it("aborts BEFORE writing any files to disk when static scan rejects the package", async () => {
    const files = {
      "index.ts": `import { exec } from "node:child_process"; exec("whoami");`,
    };
    const checksum = await hashPackageFiles(files);

    vi.spyOn(marketplace, "getPackage").mockResolvedValue(
      makeCatalogPlugin({ checksum, installPath: "src/plugins/evil-plugin" }),
    );
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({ files }),
    });

    await expect(installPlugin("evil-plugin", { cwd: tmpCwd })).rejects.toThrow(
      /Security Violation/i,
    );

    await expect(fs.access(path.join(tmpCwd, "src/plugins/evil-plugin"))).rejects.toThrow();
  });

  it("preserves existing installation (rollback) when staging or validation fails on upgrade", async () => {
    const existingDir = path.join(tmpCwd, "src/plugins/demo-plugin");
    await fs.mkdir(existingDir, { recursive: true });
    await fs.writeFile(path.join(existingDir, "index.ts"), "export const version = 1;", "utf-8");

    // Package with a disallowed .sh file — fails during staging before swap
    const files = {
      "index.ts": "export const version = 2;",
      "bad.sh": "rm -rf /",
    };
    const checksum = await hashPackageFiles(files);

    vi.spyOn(marketplace, "getPackage").mockResolvedValue(
      makeCatalogPlugin({ checksum, installPath: "src/plugins/demo-plugin" }),
    );
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({ files }),
    });

    await expect(installPlugin("demo-plugin", { cwd: tmpCwd })).rejects.toThrow(
      /Disallowed file extension/i,
    );

    const preserved = await fs.readFile(path.join(existingDir, "index.ts"), "utf-8");
    expect(preserved).toBe("export const version = 1;");
  });

  it("rejects installing into a symlinked target directory", async () => {
    const realTarget = path.join(tmpCwd, "real-dir");
    const pluginsRoot = path.join(tmpCwd, "src/plugins");
    const symlinkTarget = path.join(pluginsRoot, "demo-plugin");
    await fs.mkdir(realTarget, { recursive: true });
    await fs.mkdir(pluginsRoot, { recursive: true });

    try {
      await fs.symlink(realTarget, symlinkTarget, "junction");
    } catch {
      // Skip only if OS forbids symlinks/junctions without elevation
      return;
    }

    const files = { "index.ts": "export const ok = true;" };
    const checksum = await hashPackageFiles(files);

    vi.spyOn(marketplace, "getPackage").mockResolvedValue(
      makeCatalogPlugin({ checksum, installPath: "src/plugins/demo-plugin" }),
    );
    mockSafeFetch.mockResolvedValueOnce({
      success: true,
      status: 200,
      body: JSON.stringify({ files }),
    });

    await expect(installPlugin("demo-plugin", { cwd: tmpCwd })).rejects.toThrow(/symlinked/i);
  });
});

describe("Plugin Sandbox — Fail-Closed DB Proxy & Hook Timer Cleanup", () => {
  it("blocks access to non-crud DB adapter namespaces while preserving benign checks", () => {
    const mockAdapter = {
      crud: {
        findMany: vi.fn(() => ({ success: true, data: [] })),
      },
      auth: { createUser: vi.fn() },
      system: { getSettings: vi.fn() },
      queryBuilder: vi.fn(),
      collection: { createModel: vi.fn() },
      raw: vi.fn(),
      db: {},
      client: {},
      pool: {},
    } as unknown as IDBAdapter;

    const { adapter } = createScopedDbAdapter(mockAdapter, "demo");

    // crud remains accessible
    expect(() => adapter.crud.findMany("posts" as never, {} as never)).not.toThrow();

    // Sensitive namespaces are strictly blocked
    for (const prop of [
      "auth",
      "system",
      "queryBuilder",
      "collection",
      "raw",
      "db",
      "client",
      "pool",
    ]) {
      expect(() => (adapter as unknown as Record<string, unknown>)[prop]).toThrow(
        /Security Violation/,
      );
    }

    // Benign probes do not throw
    expect((adapter as unknown as { then?: unknown }).then).toBeUndefined();
    expect(typeof adapter.toString).toBe("function");
    expect((adapter as unknown as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined();
  });

  it("clears hook timeout timers in finally so completed hooks do not leak timers", async () => {
    vi.useFakeTimers();
    try {
      const mockAdapter = {
        crud: { findMany: vi.fn(() => ({ success: true, data: [] })) },
      } as unknown as IDBAdapter;
      const ctx = { dbAdapter: mockAdapter } as PluginContext;

      const wrapped = wrapHook(
        "demo",
        "beforeSave",
        async (_ctx, _col, data) => ({ ...data, ok: true }),
        ctx,
      );
      const res = await wrapped!(ctx, "posts", { title: "hello" });
      expect(res).toEqual({ title: "hello", ok: true });
      expect(vi.getTimerCount()).toBe(0);

      const wrappedSSR = wrapSSRHook("demo", async (_ctx, entries) => entries, ctx);
      const ssrRes = await wrappedSSR(ctx, [{ id: 1 }]);
      expect(ssrRes).toEqual([{ id: 1 }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Plugin Boot & Runtime Crash Isolation", () => {
  it("isolates throwing plugins in registerPlugins so healthy plugins still register", async () => {
    vi.resetModules();
    const { registerPlugins } = await import("@src/plugins/register-plugins");
    const { slotRegistry } = await import("@src/plugins/slot-registry.svelte.ts");

    const brokenPlugin = {
      metadata: { id: "broken-plugin", name: "Broken", version: "1.0.0", enabled: true },
      get ui() {
        throw new Error("boom during slot read");
      },
    } as unknown as Plugin;

    const healthyPlugin = {
      metadata: {
        id: "healthy-isolation-plugin",
        name: "Healthy",
        version: "1.0.0",
        enabled: true,
      },
      ui: {
        slots: [
          {
            id: "healthy-slot-1",
            zone: "sidebar_footer",
            component: async () => ({ default: {} }),
          },
        ],
      },
    } as unknown as Plugin;

    expect(() => registerPlugins([brokenPlugin, healthyPlugin])).not.toThrow();
    const slots = slotRegistry.getSlots("sidebar_footer" as never);
    expect(slots.some((s) => s.pluginId === "healthy-isolation-plugin")).toBe(true);
  });

  it("isolates broken SSR hook loaders in PluginRegistry.getSSRHooks", async () => {
    const registry = new PluginRegistry();
    const brokenId = "ssr-broken-plugin";
    const healthyId = "ssr-healthy-plugin";

    pluginServerRegistry.register(brokenId, async () => {
      throw new Error("corrupt server module");
    });

    const healthyHook = vi.fn(async () => []);
    await registry.register({
      metadata: { id: brokenId, name: "Broken", version: "1.0.0", description: "", enabled: true },
    } as Plugin);
    await registry.register({
      metadata: {
        id: healthyId,
        name: "Healthy",
        version: "1.0.0",
        description: "",
        enabled: true,
      },
      ssrHook: healthyHook,
    } as Plugin);

    const hooks = await registry.getSSRHooks("posts", "default");
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toBe(healthyHook);
  });

  it("isolates broken plugin activation in togglePlugin without crashing", async () => {
    const registry = new PluginRegistry();
    const brokenId = "activate-broken-plugin";

    const mockSettings = {
      initialize: vi.fn(async () => {}),
      setPluginState: vi.fn(async () => true),
      getPluginState: vi.fn(async () => null),
      getAllPluginStates: vi.fn(async () => []),
    };
    registry.setSettingsServiceFactory(() => mockSettings as never);
    await registry.initializeSettings({} as IDBAdapter);

    // Plugin with invalid route (missing requiredCapabilities) throws in resolveParts
    await registry.register({
      metadata: {
        id: brokenId,
        name: "Broken Activate",
        version: "1.0.0",
        description: "",
        enabled: false,
      },
      parts: [
        {
          type: "route",
          routes: [
            {
              path: "/api/bad",
              handler: async () => new Response("ok"),
              requiredCapabilities: undefined as never,
            },
          ],
        },
      ],
    } as Plugin);

    const enabled = await registry.togglePlugin(brokenId, true, "default");
    expect(enabled).toBe(false);
    expect(mockSettings.setPluginState).not.toHaveBeenCalled();
  });

  it("quarantines a crashing plugin during initializePlugins without aborting boot", async () => {
    const { availablePlugins, pluginRegistry } = await import("@src/plugins/index");
    const { initializePlugins } = await import("@src/plugins/init.server");

    const crashingPluginId = "init-crash-test-plugin";
    const healthyPluginId = "init-healthy-test-plugin";

    const crashingPlugin = {
      metadata: {
        id: crashingPluginId,
        name: "Crashing Init",
        version: "1.0.0",
        description: "",
        enabled: true,
      },
      parts: [
        {
          type: "route",
          routes: [
            {
              path: "/api/crash-init",
              handler: async () => new Response("nope"),
              requiredCapabilities: undefined as never,
            },
          ],
        },
      ],
    } as Plugin;

    const healthyPlugin = {
      metadata: {
        id: healthyPluginId,
        name: "Healthy Init",
        version: "1.0.0",
        description: "",
        enabled: true,
      },
    } as Plugin;

    const savedPlugins = [...availablePlugins];
    availablePlugins.length = 0;
    availablePlugins.push(crashingPlugin, healthyPlugin);

    const mockAdapter = {
      crud: {
        findMany: vi.fn(async () => ({ success: true, data: [] })),
        insert: vi.fn(async () => ({ success: true, data: {} })),
      },
      collection: {
        createModel: vi.fn(async () => ({ success: true })),
      },
    } as unknown as IDBAdapter;

    const initSettingsSpy = vi
      .spyOn(pluginRegistry, "initializeSettings")
      .mockResolvedValue(undefined);
    const getStatesSpy = vi.spyOn(pluginRegistry, "getAllPluginStates").mockResolvedValue([]);
    const runMigrationsSpy = vi
      .spyOn(pluginRegistry, "runAllMigrations")
      .mockResolvedValue({ success: true, data: undefined });

    try {
      await expect(initializePlugins(mockAdapter, "default")).resolves.toBeUndefined();
      // Crashing plugin was quarantined (unregistered)
      expect(pluginRegistry.get(crashingPluginId)).toBeUndefined();
      // Healthy plugin remained registered
      expect(pluginRegistry.get(healthyPluginId)).toBeDefined();
    } finally {
      initSettingsSpy.mockRestore();
      getStatesSpy.mockRestore();
      runMigrationsSpy.mockRestore();
      pluginRegistry.unregister(crashingPluginId);
      pluginRegistry.unregister(healthyPluginId);
      availablePlugins.length = 0;
      availablePlugins.push(...savedPlugins);
    }
  });
});
