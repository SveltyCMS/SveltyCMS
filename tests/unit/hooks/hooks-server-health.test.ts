/**
 * @file tests/unit/hooks/hooks-server-health.test.ts
 * @description Public health fast path in the root `handle` hook.
 *
 * The anonymous response must stay a liveness probe: only status, overallStatus
 * and ready. Diagnostics (uptime, database, lanes, timestamps) are opt-in via
 * the diagnostics gate and must not appear for plain probes.
 */

import { describe, expect, it, vi } from "vitest";
import { handle } from "@src/hooks.server";

const MINIMAL_KEYS = ["overallStatus", "ready", "status"];

async function callHandle(path: string, init?: RequestInit): Promise<Response> {
  const url = new URL(`http://localhost${path}`);
  const request = new Request(url, init);
  const event = {
    url,
    request,
    locals: {},
    params: {},
    route: { id: "/health" },
    cookies: {
      get: vi.fn(),
      getAll: vi.fn(() => []),
      set: vi.fn(),
      delete: vi.fn(),
      serialize: vi.fn(),
    },
    fetch: vi.fn(),
    getClientAddress: () => "127.0.0.1",
    isDataRequest: false,
    isSubRequest: false,
    platform: undefined,
    setHeaders: vi.fn(),
  };
  const resolve = vi.fn();
  return (await handle({ event: event as never, resolve: resolve as never })) as Response;
}

describe("hooks.server health fast path", () => {
  it("GET /health returns only the minimal liveness payload", async () => {
    const res = await callHandle("/health");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-svelty-lane")).toBe("HEALTH");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(MINIMAL_KEYS);
    expect(["healthy", "unhealthy"]).toContain(body.status);
    expect(typeof body.overallStatus).toBe("string");
    expect(typeof body.ready).toBe("boolean");
    expect(body).not.toHaveProperty("database");
    expect(body).not.toHaveProperty("uptime");
    expect(body).not.toHaveProperty("lanes");
    expect(body).not.toHaveProperty("timestamp");
  });

  it("health aliases stay minimal without a diagnostics query flag", async () => {
    for (const path of ["/api/system/health", "/readyz"]) {
      const res = await callHandle(path);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(MINIMAL_KEYS);
      expect(res.headers.get("x-svelty-lane")).toBe("HEALTH");
    }
  });
});
