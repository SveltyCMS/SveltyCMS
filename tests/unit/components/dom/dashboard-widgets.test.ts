/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/dashboard-widgets.test.ts
 * @description Real-DOM regressions for the dashboard widgets that reported
 * "Widget Load Error":
 *
 * - Unified Metrics mutated component state while rendering (`state_unsafe_mutation`).
 * - Online Users leaked an email-derived hash to gravatar.com.
 * - Last 5 Media keyed rows by `id` although the API returns `_id`.
 * - System Logs expected a bare array although the API returns `{ logs }`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UnifiedMetrics from "@src/routes/(app)/dashboard/widgets/unified-metrics/index.svelte";
import OnlineUsers from "@src/routes/(app)/dashboard/widgets/user-online/index.svelte";
import LogsWidget from "@src/routes/(app)/dashboard/widgets/logs/index.svelte";
import Last5Media from "@src/routes/(app)/dashboard/widgets/last5-media/index.svelte";
import { resetClientLicenseCache } from "@utils/client-license-cache";
import { renderComponent, settle } from "./render";

const METRICS = {
  requests: { total: 10, errors: 1, errorRate: 1, avgResponseTime: 100 },
  authentication: { validations: 5, failures: 0, successRate: 99, cacheHitRate: 80 },
  api: { requests: 10, errors: 0, cacheHitRate: 90 },
  security: { rateLimitViolations: 0, cspViolations: 0, authFailures: 0 },
  performance: { slowRequests: 0, avgHookExecutionTime: 1, bottlenecks: [] },
  uptime: 1000,
  timestamp: 1,
};

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function installFetch(payloadFor: (url: string) => unknown): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("license-status")) {
      return jsonResponse({ active: true, hasLicense: true, daysRemaining: null });
    }
    return jsonResponse(payloadFor(url));
  }) as unknown as typeof fetch;
}

describe("dashboard widgets", () => {
  beforeEach(() => {
    localStorage.clear();
    resetClientLicenseCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Unified Metrics renders fetched metrics without mutating state in the template", async () => {
    installFetch(() => METRICS);
    const { target, cleanup } = renderComponent(UnifiedMetrics, {
      widgetId: "unified-1",
      size: { w: 2, h: 3 },
    });

    try {
      await vi.waitFor(() => expect(target.textContent).toContain("99"));
      expect(target.querySelector(".error-state")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("Online Users renders initials instead of a gravatar URL built from the email", async () => {
    installFetch(() => ({
      onlineUsers: [
        {
          id: "u1",
          name: "Ada Lovelace",
          email: "ada@example.com",
          role: "editor",
          avatarUrl: null,
          onlineMinutes: 5,
          onlineTime: "2026-01-01T10:00:00.000Z",
        },
      ],
    }));
    const { target, cleanup } = renderComponent(OnlineUsers, {
      widgetId: "online-1",
      size: { w: 1, h: 2 },
    });

    try {
      await vi.waitFor(() => expect(target.textContent).toContain("Ada Lovelace"));
      expect(target.querySelector('img[src*="gravatar"]')).toBeNull();
      expect(target.textContent).toContain("AL");
    } finally {
      cleanup();
      await settle();
    }
  });

  it("Last 5 Media renders rows keyed by the stored _id", async () => {
    installFetch(() => [
      { _id: "m1", filename: "first.png", mimeType: "image/png", size: 10 },
      { _id: "m2", filename: "second.png", mimeType: "image/png", size: 20 },
    ]);
    const { target, cleanup } = renderComponent(Last5Media, {
      widgetId: "media-1",
      size: { w: 1, h: 2 },
    });

    try {
      await vi.waitFor(() => expect(target.textContent).toContain("first.png"));
      expect(target.textContent).toContain("second.png");
      expect(target.querySelector(".error-state")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("System Logs reads the list out of the paginated envelope", async () => {
    installFetch(() => ({
      logs: [
        {
          timestamp: "2026-01-01T10:00:00.000Z",
          level: "info",
          message: "Backup completed",
        },
      ],
      total: 1,
    }));
    const { target, cleanup } = renderComponent(LogsWidget, {
      widgetId: "logs-1",
      size: { w: 2, h: 2 },
    });

    try {
      await vi.waitFor(() => expect(target.textContent).toContain("Backup completed"));
    } finally {
      cleanup();
    }
  });
});
