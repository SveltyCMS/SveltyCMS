/**
 * @file tests/unit/scripts/cli-exit-codes.test.ts
 * @description Unit tests for the registrable CLI exit-code classifiers
 * (scripts/lib/cli-exit-codes.ts).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  clearCLIExitCodeHandlers,
  getCLIErrorExitCode,
  registerCLIExitCodeHandler,
} from "../../../scripts/lib/cli-exit-codes";

class ConfigError extends Error {}

describe("CLI exit-code handlers", () => {
  beforeEach(() => {
    clearCLIExitCodeHandlers();
  });

  it("returns the historical status 1 when nothing is registered", () => {
    expect(getCLIErrorExitCode({ error: new Error("boom") })).toBe(1);
  });

  it("lets a registered classifier choose the status", () => {
    registerCLIExitCodeHandler({
      handler: (error) => (error instanceof ConfigError ? 78 : undefined),
    });

    expect(getCLIErrorExitCode({ error: new ConfigError("bad config") })).toBe(78);
  });

  it("falls through to 1 for errors no classifier recognizes", () => {
    registerCLIExitCodeHandler({
      handler: (error) => (error instanceof ConfigError ? 78 : undefined),
    });

    expect(getCLIErrorExitCode({ error: new Error("ordinary") })).toBe(1);
  });

  it("takes the first registered handler that returns a valid status", () => {
    registerCLIExitCodeHandler({ handler: () => undefined });
    registerCLIExitCodeHandler({ handler: () => 7 });
    registerCLIExitCodeHandler({ handler: () => 9 });

    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(7);
  });

  it("ignores out-of-range and non-integer statuses", () => {
    registerCLIExitCodeHandler({ handler: () => 0 });
    registerCLIExitCodeHandler({ handler: () => 256 });
    registerCLIExitCodeHandler({ handler: () => 1.5 });
    registerCLIExitCodeHandler({ handler: () => 42 });

    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(42);
  });

  it("ignores a classifier that throws and continues to the next", () => {
    registerCLIExitCodeHandler({
      handler: () => {
        throw new Error("classifier broke");
      },
    });
    registerCLIExitCodeHandler({ handler: () => 12 });

    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(12);
  });

  it("drops a registration when its returned function is called", () => {
    const unregister = registerCLIExitCodeHandler({ handler: () => 33 });

    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(33);
    unregister();
    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(1);
  });

  it("accepts the boundary statuses 1 and 255", () => {
    registerCLIExitCodeHandler({ handler: () => 255 });

    expect(getCLIErrorExitCode({ error: new Error("x") })).toBe(255);
  });
});
