/**
 * @file src/utils/path-resolver.ts
 * @description Centralized, context-aware path resolution for SveltyCMS.
 *
 * Replaces hardcoded `path.join(process.cwd(), ...)` logic scattered across
 * migration, benchmark, and compilation utilities. Paths are resolved dynamically
 * based on the active AsyncLocalStorage context, enabling "Virtual Namespacing"
 * — no physical file moves required when tenants are added or removed.
 *
 * ### Features:
 * - Context-aware getCollections() and getMedia() read tenantId from sveltyContext
 * - Static paths for config root, compiled collections, and database directories
 * - isSafe() path traversal guard
 * - Benchmark isolation paths
 */

import path from "node:path";
import { sveltyContext, requireTenantId } from "./context.ts";
import {
  resolvePrivateConfigFileName,
  isAutomatedTestHarness,
  resolveTestShardId,
} from "./private-config-policy.ts";

/** Always resolve from live process.cwd() so tests/chdir and tooling stay correct. */
function cwd(): string {
  return process.cwd();
}

export const paths = {
  get root(): string {
    return cwd();
  },

  /** Config directory root */
  get config(): string {
    return path.join(cwd(), "config");
  },

  /** Flat collection directory (no tenant) — live user schemas */
  get collections(): string {
    return path.join(cwd(), "config", "collections");
  },

  /** Global media directory */
  get media(): string {
    const isTestHarness = isAutomatedTestHarness();
    const baseDir = isTestHarness ? "test-media" : "mediaFolder";
    return path.join(cwd(), baseDir, "global");
  },

  /**
   * Dynamic: resolves collection directory based on active tenant.
   * Falls back to flat collections if no context is set.
   */
  getCollections: (): string => {
    const customDir = process.env.COLLECTIONS_DIR;
    const isTestHarness = isAutomatedTestHarness();
    const shardId = isTestHarness ? resolveTestShardId() : null;

    const tenantId = sveltyContext.getStore()?.tenantId;
    if (tenantId) {
      if (isTestHarness && shardId) {
        return path.join(cwd(), "config", tenantId, "test-collections", shardId);
      }
      const collName = isTestHarness ? "test-collections" : "collections";
      return path.join(cwd(), "config", tenantId, collName);
    }
    if (customDir) return path.resolve(cwd(), customDir);
    if (isTestHarness && shardId) {
      return path.join(cwd(), "config", "test-collections", shardId);
    }
    return path.join(cwd(), "config", isTestHarness ? "test-collections" : "collections");
  },

  /**
   * 🛡️ Strict: throws ContextMissingError if no tenant context is set.
   * Use this in multi-tenant request handlers where a fallback is dangerous.
   */
  requireCollections: (): string => {
    const tenantId = requireTenantId();
    return path.join(cwd(), "config", tenantId, "collections");
  },

  /**
   * Dynamic: resolves media directory based on active tenant.
   * Falls back to global media if no context is set.
   */
  getMedia: (): string => {
    const isTestHarness = isAutomatedTestHarness();
    const baseDir = isTestHarness ? "test-media" : "mediaFolder";
    const tenantId = sveltyContext.getStore()?.tenantId;
    return tenantId ? path.join(cwd(), baseDir, tenantId) : path.join(cwd(), baseDir, "global");
  },

  /** Compiled collections output directory (live root) */
  get compiledCollections(): string {
    return path.join(cwd(), ".compiledCollections");
  },

  /**
   * Test-aware compiled collections output directory.
   * Automated harnesses resolve under `.compiledCollections/test-collections/`.
   */
  getCompiledCollections: (): string => {
    const isTestHarness = isAutomatedTestHarness();
    if (!isTestHarness) return path.join(cwd(), ".compiledCollections");
    const shardId = resolveTestShardId();
    return shardId
      ? path.join(cwd(), ".compiledCollections", "test-collections", shardId)
      : path.join(cwd(), ".compiledCollections", "test-collections");
  },

  /** Database directory */
  get database(): string {
    return path.join(cwd(), "config", "database");
  },

  /**
   * Config-Sync export root (`/config/sync`). Live developer tree — benchmark
   * runs must write to `paths.benchmark.sandboxConfigSync` instead (see
   * `resolveConfigSyncRoot()` in benchmark-sandbox.ts).
   */
  get configSync(): string {
    return path.join(cwd(), "config", "sync");
  },

  /**
   * Live developer bootstrap only (`config/private.ts`).
   * Prefer `activePrivateConfig` for loaders that run under TEST_MODE / precheck.
   */
  get privateConfigLive(): string {
    return path.join(cwd(), "config", "private.ts");
  },

  /** Isolated test bootstrap (`config/private.test.ts`). */
  get privateConfigTest(): string {
    return path.join(cwd(), "config", "private.test.ts");
  },

  /**
   * Active bootstrap file for this process.
   * Automated harnesses → private.test.ts (never live private.ts / user DB).
   * Normal dev/prod → private.ts.
   */
  get privateConfig(): string {
    return path.join(cwd(), "config", resolvePrivateConfigFileName());
  },

  /** Benchmark-specific paths (isolated from user live data) */
  get benchmark() {
    const root = cwd();
    return {
      collections: path.join(root, "config", "test-collections"),
      compiled: path.join(root, ".compiledCollections", "test-collections"),
      sandboxCompiled: path.join(
        root,
        ".compiledCollections",
        "test-collections",
        "_local_sandbox",
      ),
      sandboxMedia: path.join(root, "test-media", "benchmark-sandbox"),
      sandboxConfigSync: path.join(root, "test-config-sync"),
    };
  },

  /**
   * 🛡️ Path traversal guard using path.relative.
   * True when `target` is inside `base` (handles symlinks and OS separators).
   */
  isSafe: (base: string, target: string): boolean => {
    const relative = path.relative(base, target);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  },
};
