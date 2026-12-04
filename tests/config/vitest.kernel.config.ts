/**
 * @file vitest.kernel.config.ts
 * @description Dedicated Vitest configuration for the SveltyCMS Kernel Test Layer
 * (real in-memory SQLite + real SDK namespaces + upgrade-path fixtures + fast-check
 * property fuzzing & fault injection).
 *
 * Features:
 * - Targets `tests/kernel/**\/*.test.ts` exclusively with zero global unit mocks
 * - Inherits path aliases and SSR conditions matching `vitest.config.ts`
 * - Enforces `TEST_MODE=true` and `QUIET=true` with zero live-config filesystem access
 * - Fast isolated forks with Node experimental-warning suppression
 */

import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathAliases } from "../../path-aliases.ts";

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const isCI = process.env.CI === "true" || process.env.CI === "1";

const resolvedAliases = Object.fromEntries(
  Object.entries(pathAliases).map(([key, value]) => [key, path.resolve(__dirname, value)]),
);

export default defineConfig({
  plugins: [svelte({ configFile: false } as Parameters<typeof svelte>[0])],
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
    passWithNoTests: false,
    slowTestThreshold: 1000,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ["tests/kernel/**/*.test.ts", "tests/integration/db-differential-equivalence.test.ts"],
    exclude: ["node_modules", ".svelte-kit"],
    reporters: isCI ? ["dot", "github-actions"] : ["default"],
    silent: "passed-only",
    pool: "forks",
    isolate: true,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    env: {
      TEST_MODE: "true",
      MEDIA_FOLDER: "tests/integration/.media",
      QUIET: "true",
      SVELTY_SQLITE_GROUP_COMMIT: "0",
    },
  },
});
