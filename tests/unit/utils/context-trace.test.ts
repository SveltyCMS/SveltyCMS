/**
 * @file tests/unit/utils/context-trace.test.ts
 * @description Unit tests for distributed tracing helpers in `@src/utils/context`.
 *
 * Features:
 * - `runWithTrace(..., false, ...)` short-circuits span recording while still running work
 * - `runWithTrace(..., true, ...)` records sync and async spans with names and numeric durations
 * - `getTrace()` exposes the active trace context
 */

import { describe, expect, it } from "vitest";
import { getTrace, runWithTrace, traceSpan, traceSpanSync } from "@src/utils/context";

describe("context tracing", () => {
  it("accumulates no spans when tracing is disabled but still executes work", async () => {
    const res = await runWithTrace("test-trace-disabled", false, async () => {
      const syncValue = traceSpanSync("sync-task", () => 42);
      const asyncValue = await traceSpan("async-task", async () => 100);
      const trace = getTrace();
      expect(trace).toBeDefined();
      expect(trace?.enabled).toBe(false);
      expect(trace?.traceId).toBe("test-trace-disabled");
      expect(trace?.spans).toHaveLength(0);
      return syncValue + asyncValue;
    });

    expect(res).toBe(142);
  });

  it("records sync and async spans with names and durations when tracing is enabled", async () => {
    const res = await runWithTrace("test-trace-enabled", true, async () => {
      const syncValue = traceSpanSync("sync-task-2", () => 200);
      const asyncValue = await traceSpan("async-task-2", async () => 300);
      const trace = getTrace();
      expect(trace).toBeDefined();
      expect(trace?.enabled).toBe(true);
      expect(trace?.traceId).toBe("test-trace-enabled");
      expect((trace?.spans ?? []).map((span) => span.name)).toEqual([
        "sync-task-2",
        "async-task-2",
      ]);
      for (const span of trace?.spans ?? []) {
        expect(typeof span.duration).toBe("number");
        expect(span.duration).toBeGreaterThanOrEqual(0);
      }
      return syncValue + asyncValue;
    });

    expect(res).toBe(500);
  });
});
