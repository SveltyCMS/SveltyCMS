/**
 * @file tests/config/vitest.precheck.config.ts
 * @description Vitest config for the quick pre-commit performance pre-check:
 * the kernel layer's zero-mock `:memory:` SQLite setup, scoped to one file.
 *
 * Features:
 * - Inherits aliases, env and SSR settings from `vitest.kernel.config.ts`
 * - Single fork, no isolation churn: stable timings
 */

import { defineConfig } from "vitest/config";
import kernelConfig from "./vitest.kernel.config.ts";

export default defineConfig({
  ...kernelConfig,
  test: {
    ...kernelConfig.test,
    include: ["tests/benchmarks/precheck-hot-path.test.ts"],
    silent: false,
    fileParallelism: false,
  },
});
