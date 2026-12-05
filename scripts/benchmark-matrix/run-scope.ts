/**
 * @file scripts/benchmark-matrix/run-scope.ts
 * @description Invocation-scope contract shared by the matrix runner and the report writer.
 *
 * A tier (`competitive`, `core`) or `--only` invocation is a subset of the benchmark
 * registry. It may persist its own trend rows, but it must never rewrite a published
 * ledger — those claim full-registry coverage (`62/62 tests`). The scope is published
 * as an env stamp so every spawned test process reaches the same decision.
 *
 * ### Features:
 * - `isFullSuiteInvocation` — registry-complete vs. subset
 * - `FULL_SUITE_ENV` / `shouldPublishLedgers` — the child-process contract
 * - Dependency-free: unit-testable without the `bun:sqlite` history stack
 */

/** Env stamp the runner publishes for itself and every spawned test process. */
export const FULL_SUITE_ENV = "SVELTY_BENCH_FULL_SUITE";

/**
 * @description True when the invocation ran every discovered benchmark file.
 * An empty discovery set is never "full", so a failed scan cannot enable writes.
 */
export function isFullSuiteInvocation(
  testFiles: readonly string[],
  discoveredTestFiles: readonly string[],
): boolean {
  return testFiles.length > 0 && testFiles.length === discoveredTestFiles.length;
}

/** Read the runner's stamp; only an explicit `1` enables published-ledger writes. */
export function shouldPublishLedgers(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FULL_SUITE_ENV] === "1";
}
