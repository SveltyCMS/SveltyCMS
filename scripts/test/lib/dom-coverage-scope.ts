/**
 * @file scripts/test/lib/dom-coverage-scope.ts
 * @description Single source of truth for the component/DOM coverage surface.
 *
 * The DOM suite mounts Svelte components with the client build in jsdom, so only
 * UI source is honestly attributable to it: every `.svelte` file under `src/`
 * plus the TS helpers colocated with components and widgets. Server-side TS
 * (route loaders, databases, services, plugins) is measured by the unit and
 * integration suites and deliberately excluded here — including it would report
 * ~1 % server coverage under a "component coverage" label.
 *
 * Features:
 * - Shared include/exclude globs consumed by `tests/config/vitest.dom.config.ts`
 * - Measured floors (2026-12-23 baseline) with a ~3 pp margin, global and per area
 * - `isDomUiSourceFile()` matcher reused by `scripts/merge-coverage.ts`
 * - Area globs that a guard test verifies against the real source tree
 */

export interface CoverageThresholds {
  lines: number;
  functions: number;
  branches: number;
  statements: number;
}

export const DOM_COVERAGE_INCLUDE: readonly string[] = [
  "src/**/*.svelte",
  "src/components/**/*.ts",
  "src/widgets/**/*.ts",
];

export const DOM_COVERAGE_EXCLUDE: readonly string[] = [
  "src/paraglide/**",
  "src/**/*.d.ts",
  "src/**/*.test.ts",
  "src/**/tests/**",
];

export const DOM_COVERAGE_UI_SCOPE =
  "src/**/*.svelte + src/components/**/*.ts + src/widgets/**/*.ts";

/**
 * Measured 2026-12-23 (`bun run test:coverage:dom`, Windows, Node 26):
 * 562 files (446 Svelte + 116 component/widget TS), 53,171 lines.
 * Three DOM runs spread 25.71–26.28 lines · 26.65–27.68 functions ·
 * 19.05–19.23 branches · 25.69–26.40 statements (async DOM effects make the
 * covered numerator move a little between runs).
 *
 * Floors sit ~3 points below the lowest observed run so the gate stays green
 * across reruns and platforms while a real regression still fails. Vitest checks
 * the global floor and every area glob in addition (never instead).
 */
export const DOM_COVERAGE_GLOBAL_THRESHOLDS: CoverageThresholds = {
  lines: 22,
  functions: 23,
  branches: 16,
  statements: 22,
};

/**
 * Measured per area across runs (worst observed lines / functions / branches /
 * statements):
 * - components: 223 files, 31.72 / 33.37 / 25.88 / 32.04
 * - widgets:    160 files, 15.91 / 15.27 / 11.14 / 15.40
 * - routes:     152 Svelte pages, 25.35 / 26.30 / 17.47 / 25.31
 * - plugins:     23 Svelte views, 10.97 / 11.65 / 7.30 / 11.29
 */
export const DOM_COVERAGE_AREA_THRESHOLDS: Readonly<Record<string, CoverageThresholds>> = {
  "src/components/**": { lines: 29, functions: 30, branches: 23, statements: 29 },
  "src/widgets/**": { lines: 13, functions: 13, branches: 9, statements: 13 },
  "src/routes/**/*.svelte": { lines: 23, functions: 24, branches: 14, statements: 23 },
  "src/plugins/**/*.svelte": { lines: 9, functions: 9, branches: 5, statements: 9 },
};

export const DOM_COVERAGE_THRESHOLD_GLOBS: readonly string[] = Object.keys(
  DOM_COVERAGE_AREA_THRESHOLDS,
);

export function normalizeCoveragePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * True when a repo-relative path belongs to the UI surface the DOM run measures.
 * Mirrors `DOM_COVERAGE_INCLUDE` / `DOM_COVERAGE_EXCLUDE` so a merge summary can
 * report UI coverage without importing Vitest.
 */
export function isDomUiSourceFile(file: string): boolean {
  const path = normalizeCoveragePath(file);
  if (path.startsWith("src/paraglide/")) return false;
  if (path.endsWith(".d.ts") || path.endsWith(".test.ts")) return false;
  if (path.includes("/tests/")) return false;
  if (path.endsWith(".svelte")) return path.startsWith("src/");
  if (path.endsWith(".ts")) {
    return path.startsWith("src/components/") || path.startsWith("src/widgets/");
  }
  return false;
}
