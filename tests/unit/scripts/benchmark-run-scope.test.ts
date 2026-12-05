/**
 * @file tests/unit/scripts/benchmark-run-scope.test.ts
 * @description Unit tests for the benchmark invocation-scope contract.
 *
 * A published ledger claims full-registry coverage. A tier (`competitive`, `core`)
 * or `--only` invocation is a subset and must never republish it; these tests pin
 * the predicate and the env stamp both the runner and the report writer share.
 */

import { describe, expect, it } from "vitest";
import {
  FULL_SUITE_ENV,
  isFullSuiteInvocation,
  shouldPublishLedgers,
} from "../../../scripts/benchmark-matrix/run-scope";

const DISCOVERED = ["a.test.ts", "b.test.ts", "c.test.ts"] as const;

describe("benchmark invocation scope", () => {
  it("marks a run that covered every discovered file as full", () => {
    expect(isFullSuiteInvocation(DISCOVERED, DISCOVERED)).toBe(true);
    expect(isFullSuiteInvocation([...DISCOVERED], DISCOVERED)).toBe(true);
  });

  it("marks a tier or --only subset as partial", () => {
    expect(isFullSuiteInvocation(["a.test.ts"], DISCOVERED)).toBe(false);
    expect(isFullSuiteInvocation(DISCOVERED.slice(0, 2), DISCOVERED)).toBe(false);
  });

  it("never marks an empty discovery as full", () => {
    expect(isFullSuiteInvocation([], [])).toBe(false);
    expect(isFullSuiteInvocation([], DISCOVERED)).toBe(false);
  });

  it("publishes ledgers only for the explicit full-suite stamp", () => {
    expect(shouldPublishLedgers({ [FULL_SUITE_ENV]: "1" })).toBe(true);
    expect(shouldPublishLedgers({ [FULL_SUITE_ENV]: "0" })).toBe(false);
    expect(shouldPublishLedgers({ [FULL_SUITE_ENV]: "true" })).toBe(false);
    expect(shouldPublishLedgers({})).toBe(false);
  });
});
