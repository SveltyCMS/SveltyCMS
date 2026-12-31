/**
 * @file tests/unit/utils/navigation-safe.test.ts
 * @description `navigateSafely` / `isNavigationAbortError` and the NavigationManager
 * abort handling: a navigation superseded by a newer one rejects its `goto` with
 * `new Error("navigation aborted")`. That is expected and must be swallowed, while
 * every other failure is logged instead of becoming an unhandled rejection.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { goto } from "$app/navigation";
import { logger } from "@src/utils/logger";
import { isNavigationAbortError, navigateSafely, navigationManager } from "@src/utils/navigation";

const gotoMock = vi.mocked(goto);
const errorSpy = vi.mocked(logger.error);

describe("isNavigationAbortError", () => {
  it("recognises SvelteKit's abort rejection", () => {
    expect(isNavigationAbortError(new Error("navigation aborted"))).toBe(true);
  });

  it("rejects any other Error message", () => {
    expect(isNavigationAbortError(new Error("boom"))).toBe(false);
    expect(isNavigationAbortError(new Error(""))).toBe(false);
  });

  it("is false for non-Error values and look-alike objects", () => {
    expect(isNavigationAbortError("navigation aborted")).toBe(false);
    expect(isNavigationAbortError({ message: "navigation aborted" })).toBe(false);
    expect(isNavigationAbortError(null)).toBe(false);
    expect(isNavigationAbortError(undefined)).toBe(false);
  });
});

describe("navigateSafely", () => {
  beforeEach(() => {
    gotoMock.mockReset();
    errorSpy.mockClear();
  });

  it("calls goto with the href alone when no options are given", async () => {
    gotoMock.mockResolvedValueOnce(undefined);

    await navigateSafely("/config");

    expect(gotoMock).toHaveBeenCalledTimes(1);
    expect(gotoMock).toHaveBeenCalledWith("/config");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("forwards options to goto", async () => {
    gotoMock.mockResolvedValueOnce(undefined);

    await navigateSafely("/config?tab=users", { replace: true });

    expect(gotoMock).toHaveBeenCalledWith("/config?tab=users", { replace: true });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("resolves and stays quiet when the navigation was superseded", async () => {
    gotoMock.mockRejectedValueOnce(new Error("navigation aborted"));

    await expect(navigateSafely("/config")).resolves.toBeUndefined();

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs any other failure instead of rejecting", async () => {
    gotoMock.mockRejectedValueOnce(new Error("boom"));

    await expect(navigateSafely("/config", { replace: true })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("/config");
  });
});

describe("NavigationManager abort handling", () => {
  beforeEach(() => {
    gotoMock.mockReset();
    errorSpy.mockClear();
  });

  it("treats an aborted goto as the newer navigation winning", async () => {
    gotoMock.mockRejectedValueOnce(new Error("navigation aborted"));

    await navigationManager.toList();

    expect(errorSpy).not.toHaveBeenCalled();
    expect(navigationManager.isNavigating).toBe(false);
  });

  it("logs a failed goto and still clears the navigating flag", async () => {
    gotoMock.mockRejectedValueOnce(new Error("boom"));

    await navigationManager.toList();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(navigationManager.isNavigating).toBe(false);
  });
});
