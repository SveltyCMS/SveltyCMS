/**
 * @file vitest.browser.config.ts
 * @description Real-Chromium Vitest Browser Mode configuration for critical interactive Svelte 5 components.
 *
 * Features:
 * - Playwright Chromium provider (`@vitest/browser-playwright`) running headless with zero hang risk
 * - Exact client-side path aliases and `$app/*` mocks mirrored from `vitest.dom.config.ts`
 * - Native browser DOM, layout geometry, `postMessage`, focus, and Svelte 5 Proxy fidelity
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { playwright } from "@vitest/browser-playwright";
import type { PluginOption } from "vite";
import { defineConfig } from "vitest/config";
import { pathAliases } from "../../path-aliases.ts";

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const resolvedAliases = Object.fromEntries(
  Object.entries(pathAliases).map(([key, value]) => [key, path.resolve(__dirname, value)]),
);

export default defineConfig({
  plugins: [
    svelte({
      configFile: false,
      compilerOptions: { experimental: { async: true } },
    }) as unknown as PluginOption,
  ],
  resolve: {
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
      "iconify-icon": path.resolve(__dirname, "tests/unit/components/dom/mocks/iconify-icon.ts"),
      "@mongodb-js/zstd": path.resolve(
        __dirname,
        "tests/unit/components/dom/mocks/optional-zstd.ts",
      ),
    },
    extensions: [".ts", ".js", ".json"],
  },
  define: {
    "import.meta.env.SSR": "false",
  },
  test: {
    globals: true,
    // Three Chromium instances on a small CI runner can starve memory/CPU and
    // fail before the tests run. The suite takes seconds serially.
    fileParallelism: false,
    include: ["tests/browser/**/*.browser.test.ts"],
    setupFiles: [path.resolve(__dirname, "tests/browser/setup.ts")],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    silent: "passed-only",
    env: {
      TEST_MODE: "true",
      QUIET: "true",
    },
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      ui: false,
      screenshotFailures: false,
      viewport: { width: 1280, height: 800 },
      instances: [{ browser: "chromium" }],
    },
  },
});
