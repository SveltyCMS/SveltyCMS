/**
 * @file tests/unit/utils/write-profiler.test.ts
 * @description Write-path profiler contract: disabled no-op, bounded ring retention,
 * aggregate summary lines (no synchronous per-span stderr), and opt-in streaming.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const TIMER_KEY = "__SVELTY_WRITE_PROFILER_TIMER__";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  const host = globalThis as Record<string, unknown>;
  const timer = host[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
  if (timer) clearInterval(timer);
  delete host[TIMER_KEY];
});

describe("write-profiler", () => {
  it("is a zero-overhead no-op when PROFILE_WRITE is unset", async () => {
    vi.stubEnv("PROFILE_WRITE", "");
    vi.resetModules();
    const profiler = await import("@src/utils/write-profiler");
    expect(profiler.PROFILE_WRITE_ENABLED).toBe(false);

    const end = profiler.profileMark("never-recorded");
    end();
    expect(profiler.takeProfileSpans()).toEqual([]);
    expect(profiler.profileSpan("sync", () => 42)).toBe(42);
    await expect(profiler.profileSpan("async", async () => "ok")).resolves.toBe("ok");
    expect(profiler.takeProfileSpans()).toEqual([]);
  });

  it("retains a bounded ring and emits aggregated summary lines instead of per-span writes", async () => {
    vi.stubEnv("PROFILE_WRITE", "1");
    vi.resetModules();
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const profiler = await import("@src/utils/write-profiler");

    for (let i = 0; i < 600; i++) {
      const end = profiler.profileMark("db:ins:stmt");
      end();
    }
    const spans = profiler.takeProfileSpans();
    expect(spans).toHaveLength(500);
    expect(spans.every((span) => span.label === "db:ins:stmt")).toBe(true);

    expect(profiler.profileSpan("sync", () => 7)).toBe(7);
    await expect(profiler.profileSpan("async", async () => "ok")).resolves.toBe("ok");

    // No per-span lines were written before the summary flush.
    expect(stderrSpy).not.toHaveBeenCalled();
    profiler.flushProfileSummary();
    const written = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toContain("[WRITE-PROFILE-SUMMARY] label=db:ins:stmt count=600");
    expect(written).toContain("[WRITE-PROFILE-SUMMARY] label=sync count=1");
    expect(written).toContain("[WRITE-PROFILE-SUMMARY] label=async count=1");
    expect(written).not.toContain("[WRITE-PROFILE] db:ins:stmt:");
  });

  it("streams raw spans only when PROFILE_WRITE_STREAM=1", async () => {
    vi.stubEnv("PROFILE_WRITE", "1");
    vi.stubEnv("PROFILE_WRITE_STREAM", "1");
    vi.resetModules();
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const profiler = await import("@src/utils/write-profiler");

    expect(profiler.profileSpan("sync", () => 1)).toBe(1);
    const written = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toContain("[WRITE-PROFILE] sync:");
    expect(written).not.toContain("[WRITE-PROFILE-SUMMARY]");
  });

  it("records synchronous failures before rethrowing", async () => {
    vi.stubEnv("PROFILE_WRITE", "1");
    vi.resetModules();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const profiler = await import("@src/utils/write-profiler");

    expect(() =>
      profiler.profileSpan("boom", () => {
        throw new Error("bad");
      }),
    ).toThrow("bad");
    const spans = profiler.takeProfileSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe("boom");
  });
});
