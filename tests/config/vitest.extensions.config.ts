/**
 * @file vitest.extensions.config.ts
 * @description Standalone Vitest configuration for the SveltyCMS Extension Testing
 * Framework & Marketplace Certification Gate.
 *
 * Isolates plugin, collection widget, and dashboard widget certification suites
 * from the core unit test mock harness so extensions run against a real in-memory
 * SQLite database (`:memory:`), real `PluginRegistry`, real `PluginSettingsService`,
 * real Valibot schemas, and real marketplace security scanners without ever touching
 * live configuration (`config/private.ts` or `config/collections/`).
 *
 * Features:
 * - Targets `tests/extensions/**\/*.test.ts` by default
 * - Optional `EXT_TEST_PATTERN` env filter (file/glob path or extension slug)
 * - Mirrors `vitest.config.ts` path aliases and Svelte plugin
 * - Real `:memory:` SQLite execution with `TEST_MODE: "true"` and zero live-config access
 */

import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathAliases } from "../../path-aliases.ts";

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const isCI = process.env.CI === "true" || process.env.CI === "1";

const resolvedAliases = Object.fromEntries(
  Object.entries(pathAliases).map(([key, value]) => [key, path.resolve(__dirname, value)]),
);

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Optional filter via `EXT_TEST_PATTERN`:
 * - Path/glob (contains `/`, `\`, `*`, or `.`) narrows `test.include` directly
 *   (e.g. `EXT_TEST_PATTERN=tests/extensions/plugins-certification.test.ts`
 *   or `EXT_TEST_PATTERN=src/widgets/custom/seo/tests/**\/*.test.ts`).
 * - Bare extension slug (e.g. `EXT_TEST_PATTERN=redirect-manager` or `seo`)
 *   filters matching tests inside `tests/extensions/**\/*.test.ts` via `testNamePattern`.
 */
const rawPattern = process.env.EXT_TEST_PATTERN?.trim() ?? "";
const isPathOrGlobPattern = rawPattern.length > 0 && /[/*\\.]/.test(rawPattern);
const includePatterns = isPathOrGlobPattern
  ? [rawPattern.replaceAll("\\", "/")]
  : ["tests/extensions/**/*.test.ts"];
const testNamePattern =
  rawPattern.length > 0 && !isPathOrGlobPattern
    ? new RegExp(escapeRegex(rawPattern), "i")
    : undefined;

const cpuCount = os.cpus().length;
const defaultWorkers = Math.min(4, Math.max(1, cpuCount - 1));
const localMaxWorkers = process.env.VITEST_MAX_WORKERS
  ? Number.parseInt(process.env.VITEST_MAX_WORKERS, 10)
  : defaultWorkers;

type SveltePluginOptions = NonNullable<Parameters<typeof svelte>[0]> & {
  configFile?: boolean;
};

export default defineConfig({
  plugins: [svelte({ configFile: false } as SveltePluginOptions)],
  resolve: {
    alias: {
      ...resolvedAliases,
      "$app/environment": path.resolve(__dirname, "tests/unit/mocks/$app/environment.ts"),
      "$app/env": path.resolve(__dirname, "tests/unit/mocks/$app/environment.ts"),
      "$app/navigation": path.resolve(__dirname, "tests/unit/mocks/$app/navigation.ts"),
      "$app/state": path.resolve(__dirname, "tests/unit/mocks/$app/state.ts"),
      "$app/paths": path.resolve(__dirname, "tests/unit/mocks/$app/paths.ts"),
      "$app/forms": path.resolve(__dirname, "tests/unit/mocks/$app/forms.ts"),
      "$app/server": path.resolve(__dirname, "tests/unit/mocks/$app/server.ts"),
      "bun:sqlite": path.resolve(__dirname, "tests/unit/mocks/bun-sqlite.ts"),
    },
    extensions: [".ts", ".js", ".json"],
  },
  define: { "import.meta.env.SSR": "true" },
  test: {
    globals: true,
    fsModuleCache: true,
    passWithNoTests: true,
    slowTestThreshold: 1000,
    testTimeout: 30000,
    hookTimeout: 30000,
    globalSetup: [path.resolve(__dirname, "tests/unit/global-setup.ts")],
    include: includePatterns,
    ...(testNamePattern ? { testNamePattern } : {}),
    exclude: ["**/*.bun.ts", "**/*.bun.test.ts", "node_modules", ".svelte-kit"],
    reporters: isCI ? ["dot", "github-actions"] : ["default"],
    silent: "passed-only",
    pool: "forks",
    isolate: true,
    execArgv: ["--enable-source-maps", "--disable-warning=ExperimentalWarning"],
    ...(isCI ? {} : { maxWorkers: localMaxWorkers }),
    env: {
      TEST_MODE: "true",
      MEDIA_FOLDER: "tests/integration/.media",
      QUIET: "true",
    },
    diff: {
      truncateThreshold: 80,
    },
    server: {
      deps: {
        inline: [/@sveltejs\/kit/],
      },
    },
  },
});
