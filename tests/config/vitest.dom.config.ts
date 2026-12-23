/**
 * @file vitest.dom.config.ts
 * @description Client-side component interaction tests (jsdom, real Svelte 5 mount).
 *
 * The default `vitest.config.ts` forces SSR resolution (`import.meta.env.SSR: "true"`)
 * because the unit suite imports server modules. Component tests need the opposite:
 * the browser build of Svelte plus a DOM environment, otherwise `mount()` resolves to
 * `svelte/index-server.js` and throws `lifecycle_function_unavailable`.
 *
 * Features:
 * - Browser resolution + DOM environment for real Svelte 5 `mount()`
 * - Scoped component/UI coverage (all Svelte + component/widget TS helpers) with
 *   global and per-area thresholds from `scripts/test/lib/dom-coverage-scope.ts`
 * - Separate JSON report unioned per file by `scripts/merge-coverage.ts`
 */

import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathAliases } from "../../path-aliases.ts";
import {
  DOM_COVERAGE_AREA_THRESHOLDS,
  DOM_COVERAGE_EXCLUDE,
  DOM_COVERAGE_GLOBAL_THRESHOLDS,
  DOM_COVERAGE_INCLUDE,
} from "../../scripts/test/lib/dom-coverage-scope.ts";

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const resolvedAliases = Object.fromEntries(
  Object.entries(pathAliases).map(([key, value]) => [key, path.resolve(__dirname, value)]),
);

export default defineConfig({
  plugins: [
    svelte({ configFile: false, compilerOptions: { experimental: { async: true } } } as any),
  ],
  resolve: {
    // Browser resolution + client Svelte build. Without these, Vitest's SSR
    // transform imports the server entry and `mount()` is a stub that throws.
    conditions: ["browser"],
    alias: {
      ...resolvedAliases,
      "$app/env": path.resolve(__dirname, "tests/unit/components/dom/mocks/app-env.ts"),
      "$app/environment": path.resolve(__dirname, "tests/unit/components/dom/mocks/app-env.ts"),
      "$app/navigation": path.resolve(__dirname, "tests/unit/mocks/$app/navigation.ts"),
      "$app/state": path.resolve(__dirname, "tests/unit/mocks/$app/state.ts"),
      "$app/paths": path.resolve(__dirname, "tests/unit/mocks/$app/paths.ts"),
      "$app/forms": path.resolve(__dirname, "tests/unit/mocks/$app/forms.ts"),
      "$app/server": path.resolve(__dirname, "tests/unit/mocks/$app/server.ts"),
      // The real module schedules an icon fetch + render timer that fires after
      // jsdom teardown (`document is not defined`). The DOM suite never asserts
      // icon SVG, so an inert stub removes the timer entirely.
      "iconify-icon": path.resolve(__dirname, "tests/unit/components/dom/mocks/iconify-icon.ts"),
      // Optional native peer (MongoDB driver); absent in some checkouts. Reached via
      // `@utils/error-handling` → `handle-compression`'s guarded dynamic import.
      "@mongodb-js/zstd": path.resolve(
        __dirname,
        "tests/unit/components/dom/mocks/optional-zstd.ts",
      ),
    },
    // Match vite.config.ts: probe `.ts` first so extensionless source imports
    // do not stat `.mjs` / `.js` / `.mts` before the real file.
    extensions: [".ts", ".js", ".json"],
  },
  define: {
    "import.meta.env.SSR": "false",
  },
  test: {
    globals: true,
    fsModuleCache: true,
    environment: "jsdom",
    include: ["tests/unit/components/dom/**/*.test.ts"],
    globalSetup: [path.resolve(__dirname, "tests/unit/global-setup.ts")],
    setupFiles: [path.resolve(__dirname, "tests/unit/components/dom/setup.ts")],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    silent: "passed-only",
    env: {
      TEST_MODE: "true",
      MEDIA_FOLDER: "tests/integration/.media",
      QUIET: "true",
    },
    // Windows fork() IPC adds ~20s overhead across 64 DOM files (`threads`: ~33s vs
    // `forks`: ~54s); on Linux CI `forks` avoids single-process Vite/jsdom contention
    // (`forks`: ~35-40s vs `threads`: ~64s). Keep `isolate: true` on both.
    pool: process.platform === "win32" ? "threads" : "forks",
    isolate: true,
    // Same reason as vitest.config.ts: Node's ML-KEM Web Crypto warning is
    // intentional usage, not a test problem.
    execArgv: ["--disable-warning=ExperimentalWarning"],
    // Separate report from the unit run: the client build's statement maps are
    // incompatible with the SSR unit maps, so the two are unioned per file by
    // scripts/merge-coverage.ts instead of being merged statement-by-statement.
    coverage: {
      provider: "v8",
      reportsDirectory: "./.vitest/coverage-dom",
      reporter: ["text-summary", "json"],
      // UI-only scope: all Svelte components/pages plus the TS helpers that live
      // beside components and widgets. Server TS is measured by the unit run.
      include: [...DOM_COVERAGE_INCLUDE],
      exclude: [...DOM_COVERAGE_EXCLUDE],
      // Enforced on every `--coverage` run of the DOM suite. Global floors apply
      // to the whole scoped UI set; the area globs ratchet components, widgets,
      // route pages and plugin views separately so one area cannot hide another.
      thresholds: {
        ...DOM_COVERAGE_GLOBAL_THRESHOLDS,
        ...DOM_COVERAGE_AREA_THRESHOLDS,
      },
    },
  },
});
