/**
 * @file tests/unit/routes/setup-blocking-reason.test.ts
 * @description Matrix tests for the setup wizard blocking-reason helper.
 *
 * A disabled Next button without a visible reason is a silent dead end. The
 * helper must name the exact missing precondition for every wizard step.
 */

import { describe, expect, it } from "vitest";
import {
  SETUP_BLOCKED_FALLBACK,
  type SetupBlockingState,
  setupBlockingReason,
} from "@src/routes/setup/setup-blocking-reason";

function state(overrides: Partial<SetupBlockingState> = {}): SetupBlockingState {
  return {
    currentStep: 0,
    canProceed: false,
    dbTestPassed: false,
    useRedis: false,
    redisTestPassed: false,
    isSeeding: false,
    stepErrors: {},
    ...overrides,
  };
}

describe("setupBlockingReason", () => {
  it("returns null when the step can proceed", () => {
    expect(setupBlockingReason(state({ canProceed: true }))).toBeNull();
    expect(
      setupBlockingReason(state({ currentStep: 1, canProceed: true, stepErrors: { 1: ["x"] } })),
    ).toBeNull();
  });

  describe("step 0 (Database)", () => {
    it("asks for the database connection test when it has not passed", () => {
      expect(setupBlockingReason(state({ currentStep: 0, dbTestPassed: false }))).toBe(
        "Test the database connection before continuing.",
      );
    });

    it("falls back when the database passed and Redis is not required", () => {
      expect(
        setupBlockingReason(
          state({ currentStep: 0, dbTestPassed: true, useRedis: false, redisTestPassed: false }),
        ),
      ).toBe(SETUP_BLOCKED_FALLBACK);
    });

    it("asks for the Redis test when Redis is enabled and untested", () => {
      expect(
        setupBlockingReason(
          state({ currentStep: 0, dbTestPassed: true, useRedis: true, redisTestPassed: false }),
        ),
      ).toBe("Test the Redis connection before continuing.");
    });

    it("falls back when the database and Redis tests both passed", () => {
      expect(
        setupBlockingReason(
          state({ currentStep: 0, dbTestPassed: true, useRedis: true, redisTestPassed: true }),
        ),
      ).toBe(SETUP_BLOCKED_FALLBACK);
    });
  });

  describe("steps 1 and 3 (validation)", () => {
    it.each([1, 3])("joins step %i validation errors", (currentStep) => {
      expect(
        setupBlockingReason(
          state({
            currentStep,
            stepErrors: { [currentStep]: ["username: Required", "email: Invalid email"] },
          }),
        ),
      ).toBe("Fix these fields first: username: Required · email: Invalid email");
    });

    it.each([1, 3])("falls back on step %i without validation entries", (currentStep) => {
      expect(setupBlockingReason(state({ currentStep, stepErrors: {} }))).toBe(
        SETUP_BLOCKED_FALLBACK,
      );
      expect(setupBlockingReason(state({ currentStep, stepErrors: { [currentStep]: [] } }))).toBe(
        SETUP_BLOCKED_FALLBACK,
      );
    });
  });

  describe("step 5 (review)", () => {
    it("explains that seeding is still running", () => {
      expect(setupBlockingReason(state({ currentStep: 5, isSeeding: true }))).toBe(
        "Database seeding is still running — wait until it finishes.",
      );
    });

    it("falls back when seeding is not running", () => {
      expect(setupBlockingReason(state({ currentStep: 5, isSeeding: false }))).toBe(
        SETUP_BLOCKED_FALLBACK,
      );
    });
  });

  it("falls back for an unknown step", () => {
    expect(setupBlockingReason(state({ currentStep: 2 }))).toBe(SETUP_BLOCKED_FALLBACK);
    expect(setupBlockingReason(state({ currentStep: 99 }))).toBe(SETUP_BLOCKED_FALLBACK);
  });
});
