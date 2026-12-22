/**
 * @file tests/unit/api/system-metrics.test.ts
 * @description Unit tests for the guarded Prometheus metrics route (`GET /api/system/metrics`).
 *
 * Features:
 * - Admin GET returns Prometheus exposition with the required content type and no-store cache
 * - Non-admin GET is rejected with 403
 * - Non-GET methods are rejected with 405
 * - Dispatcher maps `/api/system/metrics` to the metrics handler without touching `/api/metrics`
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";

const { mockExportPrometheus } = vi.hoisted(() => ({
  mockExportPrometheus: vi.fn(),
}));

vi.mock("@src/services/observability/metrics-service", () => ({
  metricsService: {
    exportPrometheus: mockExportPrometheus,
  },
}));

import { handleMetricsRoutes } from "@src/routes/api/[...path]/handlers/system/system-metrics";
import { handleSystemRoutes } from "@src/routes/api/[...path]/handlers/system";

function makeEvent(
  method: string,
  url = "http://localhost/api/system/metrics",
  options: { isAdmin?: boolean } = {},
): RequestEvent {
  const isAdmin = options.isAdmin ?? true;
  return {
    request: new Request(url, { method }),
    url: new URL(url),
    locals: {
      user: { _id: isAdmin ? "admin-1" : "editor-1", isAdmin, role: isAdmin ? "admin" : "editor" },
      isAdmin,
    },
  } as unknown as RequestEvent;
}

describe("handleMetricsRoutes", () => {
  const cms = {} as unknown as LocalCMS;
  const tenantId = "tenant-1" as DatabaseId;
  const exposition = 'svelty_requests_total 3\nsvelty_requests_total{tenant="tenant-a"} 2\n';

  beforeEach(() => {
    vi.clearAllMocks();
    mockExportPrometheus.mockReturnValue(exposition);
  });

  it("returns Prometheus exposition for an admin GET", async () => {
    const res = await handleMetricsRoutes(makeEvent("GET"), cms, tenantId, ["metrics"]);

    expect(res.status).toBe(200);
    expect(mockExportPrometheus).toHaveBeenCalledTimes(1);
    expect(await res.text()).toBe(exposition);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects a non-admin GET with 403", async () => {
    await expect(
      handleMetricsRoutes(makeEvent("GET", undefined, { isAdmin: false }), cms, tenantId, [
        "metrics",
      ]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(mockExportPrometheus).not.toHaveBeenCalled();
  });

  it("rejects non-GET methods with 405", async () => {
    await expect(
      handleMetricsRoutes(makeEvent("POST"), cms, tenantId, ["metrics"]),
    ).rejects.toMatchObject({ status: 405, code: "METHOD_NOT_ALLOWED" });
    expect(mockExportPrometheus).not.toHaveBeenCalled();
  });

  it("routes /api/system/metrics through the system dispatcher", async () => {
    const res = await handleSystemRoutes(makeEvent("GET"), cms, tenantId, ["system", "metrics"]);

    expect(res).toBeDefined();
    if (!res) throw new Error("expected a metrics response");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(exposition);
  });

  it("keeps the legacy /api/metrics telemetry namespace unchanged", async () => {
    const telemetryStatus = { updateAvailable: false };
    const telemetryCms = {
      telemetry: { checkUpdateStatus: vi.fn().mockResolvedValue(telemetryStatus) },
    } as unknown as LocalCMS;

    const res = await handleSystemRoutes(
      makeEvent("GET", "http://localhost/api/metrics"),
      telemetryCms,
      tenantId,
      ["metrics"],
    );

    expect(res).toBeDefined();
    if (!res) throw new Error("expected a telemetry response");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: telemetryStatus });
    expect(mockExportPrometheus).not.toHaveBeenCalled();
  });
});
