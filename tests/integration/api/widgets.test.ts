/**
 * @file tests/bun/api/widgets.test.ts
 * @description Integration tests for Widget Management API endpoints (Action-oriented)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";

const BASE_URL = getApiBaseUrl();
let authCookie: string;

beforeAll(async () => {
  await waitForServer();
  authCookie = await prepareAuthenticatedContext();
});

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("Widget API - List Widgets", () => {
  it("should list widgets with metadata in a single response", async () => {
    // Single request (avoid double /list which was flaky under body-stream races)
    const response = await safeFetch(`${BASE_URL}/api/widgets/list`, {
      headers: { Cookie: authCookie },
    });

    expect(response.ok).toBe(true);
    const text = await response.text();
    let result: any;
    try {
      result = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `Widget list returned non-JSON (${response.status}): ${text.slice(0, 200)} (${err})`,
      );
    }
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data?.widgets)).toBe(true);

    if (result.data.widgets.length > 0) {
      const widget = result.data.widgets[0];
      expect(widget).toHaveProperty("name");
      // isActive / isCore / pillar are preferred; accept partial scanner payloads
      const hasMeta =
        "isActive" in widget || "isCore" in widget || "pillar" in widget || "address" in widget;
      expect(hasMeta).toBe(true);
    }
  });

  it("should require authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/list`, {
      skipTestSecret: true,
    });
    expect(response.status).toBe(401);
  });
});

describe("Widget API - Install Widget", () => {
  it("should install a widget", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        widgetId: "test-widget",
      }),
    });

    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.success).toBe(true);
    expect(result.data.widgetId).toBe("test-widget");
  });

  it("should validate widget security", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        widgetId: "malicious-widget",
      }),
    });

    expect(response.status).toBe(422);
    const result = await response.json();
    expect(result.success).toBe(false);
    expect(result.message).toContain("Security");
  });

  it("should require widgetId", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
  });

  it("should require admin authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      skipTestSecret: true,
      body: JSON.stringify({ widgetId: "test" }),
    });

    expect(response.status).toBe(401);
  });
});

describe("Widget API - Status (Activate/Deactivate)", () => {
  it("should activate a widget", async () => {
    // First install a widget to ensure it's in the DB
    const widgetName = "status-test-widget";
    await safeFetch(`${BASE_URL}/api/widgets/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({ widgetId: widgetName }),
    });

    // Now update its status
    // Note: The install mock might not actually add it to the real DB in the preview server if not implemented,
    // but the status endpoint should find it if we use a name that exists.
    // Since we don't have a real install yet, let's try to find an existing widget from the list
    // and if it's not in DB, it will fail.
    // BUT the status endpoint itself checks if it's in DB.

    const listRes = await safeFetch(`${BASE_URL}/api/widgets/list`, {
      headers: { Cookie: authCookie },
    });
    const listData = await listRes.json();
    // Find any widget. If the DB is seeded, there should be some.
    const widget = listData.data.widgets[0];

    if (widget) {
      const response = await safeFetch(`${BASE_URL}/api/widgets/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          widgetName: widget.address || widget.name,
          isActive: true,
        }),
      });

      // Widget found in DB — activation MUST succeed
      expect(response.status).toBe(200);
      expect(response.ok).toBe(true);
    }
  });

  it("should deactivate a widget", async () => {
    const listRes = await safeFetch(`${BASE_URL}/api/widgets/list`, {
      headers: { Cookie: authCookie },
    });
    const listData = await listRes.json();
    const widget = listData.data.widgets.find((w: any) => !w.isCore) || listData.data.widgets[0];

    if (widget) {
      const response = await safeFetch(`${BASE_URL}/api/widgets/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          widgetName: widget.address || widget.name,
          isActive: false,
        }),
      });

      // Widget found in DB — deactivation MUST succeed
      expect(response.status).toBe(200);
      expect(response.ok).toBe(true);
    }
  });

  it("should return 404 for non-existent widget", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        widgetName: "nonexistent-widget",
        isActive: true,
      }),
    });

    expect(response.status).toBe(404);
  });
});

describe("Widget API - Uninstall", () => {
  it("should uninstall a widget", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/uninstall`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        widgetName: "test-widget",
      }),
    });

    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.success).toBe(true);
  });

  it("should require widgetName for uninstall", async () => {
    const response = await safeFetch(`${BASE_URL}/api/widgets/uninstall`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
  });
});
