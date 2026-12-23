/**
 * @file tests/unit/scripts/dom-coverage-config.test.ts
 * @description Pins the DOM/component coverage surface and its thresholds.
 *
 * A threshold glob that matches no files (or a coverage include that silently
 * stops matching `.svelte` files) reports 100 % and passes vacuously. These tests
 * read the real config object and verify the include/exclude scope, that every
 * global and per-area threshold is a positive number, and that each glob matches
 * real UI source files in the tree. No Vitest spawn and no coverage report is
 * needed, so the suite stays fast and deterministic.
 *
 * Features:
 * - Asserts the DOM config wires the shared include/exclude/threshold constants
 * - Guards against vacuous passes by matching every glob against the source tree
 * - Pins the UI matcher (Svelte + component/widget TS, never server TS)
 */

import { globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import domConfig from "../../config/vitest.dom.config.ts";
import {
  DOM_COVERAGE_AREA_THRESHOLDS,
  DOM_COVERAGE_EXCLUDE,
  DOM_COVERAGE_GLOBAL_THRESHOLDS,
  DOM_COVERAGE_INCLUDE,
  DOM_COVERAGE_THRESHOLD_GLOBS,
  isDomUiSourceFile,
  normalizeCoveragePath,
  type CoverageThresholds,
} from "../../../scripts/test/lib/dom-coverage-scope.ts";

interface DomCoverageOptions {
  provider?: string;
  include?: string[];
  exclude?: string[];
  thresholds?: Record<string, unknown>;
}

interface DomConfigShape {
  test?: { coverage?: DomCoverageOptions };
}

const config = domConfig as unknown as DomConfigShape;
const METRIC_KEYS: ReadonlyArray<keyof CoverageThresholds> = [
  "lines",
  "functions",
  "branches",
  "statements",
];
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Resolve a coverage glob to sorted, repo-relative in-scope UI files (cached per glob). */
const sourceFileCache = new Map<string, string[]>();
function sourceFiles(glob: string): string[] {
  const cached = sourceFileCache.get(glob);
  if (cached) return cached;
  const files = globSync(glob, { cwd: ROOT })
    .map((file) => normalizeCoveragePath(file))
    .filter((file) => isDomUiSourceFile(file))
    .sort();
  sourceFileCache.set(glob, files);
  return files;
}

describe("DOM coverage config", () => {
  const coverage = config.test?.coverage;

  it("declares the scoped UI include and excludes generated/test files", () => {
    expect(coverage).toBeDefined();
    expect(coverage?.provider).toBe("v8");
    expect(coverage?.include).toEqual([...DOM_COVERAGE_INCLUDE]);
    expect(coverage?.exclude).toEqual([...DOM_COVERAGE_EXCLUDE]);
    expect(coverage?.include).toContain("src/**/*.svelte");
    expect(coverage?.include).toContain("src/components/**/*.ts");
    expect(coverage?.include).toContain("src/widgets/**/*.ts");
    expect(coverage?.include).not.toContain("src/**/*.{ts,svelte}");
  });

  it("has positive global thresholds", () => {
    const thresholds = coverage?.thresholds ?? {};
    for (const key of METRIC_KEYS) {
      const value = thresholds[key];
      expect(typeof value, `${key} threshold missing`).toBe("number");
      expect(value as number).toBeGreaterThanOrEqual(DOM_COVERAGE_GLOBAL_THRESHOLDS[key]);
      expect(value as number).toBeGreaterThan(0);
    }
  });

  it("has positive per-area thresholds for every declared glob", () => {
    const thresholds = coverage?.thresholds ?? {};
    expect(DOM_COVERAGE_THRESHOLD_GLOBS.length).toBeGreaterThan(0);
    for (const glob of DOM_COVERAGE_THRESHOLD_GLOBS) {
      const entry = thresholds[glob] as Record<string, unknown> | undefined;
      expect(entry, `threshold glob ${glob} missing from config`).toBeDefined();
      const expected = DOM_COVERAGE_AREA_THRESHOLDS[glob];
      for (const key of METRIC_KEYS) {
        expect(typeof entry?.[key], `${glob} ${key}`).toBe("number");
        expect(entry?.[key] as number).toBeGreaterThanOrEqual(expected[key]);
        expect(entry?.[key] as number).toBeGreaterThan(0);
      }
    }
  });

  it("includes real Svelte and component/widget TS files", () => {
    const svelte = sourceFiles("src/**/*.svelte");
    const componentTs = sourceFiles("src/components/**/*.ts");
    const widgetTs = sourceFiles("src/widgets/**/*.ts");
    expect(svelte.length).toBeGreaterThan(0);
    expect(componentTs.length).toBeGreaterThan(0);
    expect(widgetTs.length).toBeGreaterThan(0);
    for (const glob of DOM_COVERAGE_INCLUDE) {
      expect(sourceFiles(glob).length, `${glob} matched no files`).toBeGreaterThan(0);
    }
  });

  it("keeps every threshold glob matched to at least one UI source file", () => {
    for (const glob of DOM_COVERAGE_THRESHOLD_GLOBS) {
      expect(sourceFiles(glob).length, `${glob} would pass vacuously`).toBeGreaterThan(0);
    }
  });

  it("does not claim server-side TS as DOM coverage", () => {
    expect(isDomUiSourceFile("src/routes/api/[...path]/+server.ts")).toBe(false);
    expect(isDomUiSourceFile("src/databases/mongodb/auth-module.ts")).toBe(false);
    expect(isDomUiSourceFile("src/utils/logger.ts")).toBe(false);
    expect(isDomUiSourceFile("src/plugins/analytics/index.ts")).toBe(false);
    expect(isDomUiSourceFile("src/services/media/service.ts")).toBe(false);

    expect(isDomUiSourceFile("src/components/ui/button.svelte")).toBe(true);
    expect(isDomUiSourceFile("src/components/ui/tabs/chrome.ts")).toBe(true);
    expect(isDomUiSourceFile("src/widgets/core/input/index.ts")).toBe(true);
    expect(isDomUiSourceFile("src/routes/(app)/dashboard/+page.svelte")).toBe(true);
    expect(isDomUiSourceFile(".\\src\\components\\ui\\button.svelte")).toBe(true);

    expect(isDomUiSourceFile("src/components/ui/button.test.ts")).toBe(false);
    expect(isDomUiSourceFile("src/components/ui/tests/x.ts")).toBe(false);
    expect(isDomUiSourceFile("src/components/ui/types.d.ts")).toBe(false);
    expect(isDomUiSourceFile("src/paraglide/messages.js")).toBe(false);
  });
});
