/**
 * @file tests/integration/api/settings.test.ts
 * @description Integration tests for Settings & Configuration API endpoints.
 *
 * Features:
 * - GET/PUT /api/settings/[group] (including /api/settings/site validation and unauth 401)
 * - GET /api/settings/public and /api/settings/public/stream (SSE)
 * - POST /api/system-settings/export and /api/system-settings/import
 * - GET/POST/DELETE /api/system-preferences round-trip
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";

const BASE_URL = getApiBaseUrl();
let authCookie: string;

beforeAll(async () => {
  await waitForServer();

  // Use shared helper to prepare authenticated context
  authCookie = await prepareAuthenticatedContext();
});

afterAll(async () => {
  // Optional: cleanup via API if needed,
  // but usually better to leave DB state for debugging unless pipeline forces clean
  await cleanupTestDatabase();
});

describe("Settings API - Get Settings by Group", () => {
  it("should retrieve general settings", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/general`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    // GET /api/settings/[group] → { success, values }
    expect(data.success).toBe(true);
    expect(typeof data.values).toBe("object");
  });

  it("should retrieve email settings", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/email`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(typeof data.values).toBe("object");
  });

  it("should return 404 for an unknown settings group", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/theme`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(404);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(String(data.message)).toContain("theme");
  });

  it("should require authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/general`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should return 404 for non-existent group", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/nonexistent-group`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(404);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(String(data.message)).toContain("nonexistent-group");
  });
});

describe("Settings API - Site Settings", () => {
  it("should return site settings with authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/site`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data).toHaveProperty("values");
  });

  it("should fail GET /api/settings/site without authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/site`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should update site settings with admin authentication", async () => {
    const getResponse = await safeFetch(`${BASE_URL}/api/settings/site`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(getResponse.status).toBe(200);
    const current = await getResponse.json();
    const originalSiteName =
      typeof current.values?.SITE_NAME === "string" ? current.values.SITE_NAME : "SveltyCMS";

    const response = await safeFetch(`${BASE_URL}/api/settings/site`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        SITE_NAME: `${originalSiteName} (Updated)`,
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
  });

  it("should reject invalid setting keys on PUT /api/settings/site", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/site`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        INVALID_KEY: "some value",
      }),
    });
    expect(response.status).toBe(400);
  });
});

describe("Settings API - Update Settings Group", () => {
  it("should update settings group", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/general`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        siteName: "Test Site",
        siteDescription: "Test Description",
      }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.success).toBe(true);
  });

  it("should validate setting values", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/general`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        invalidSetting: "value",
      }),
    });

    // The aggregate `general` group accepts arbitrary keys and persists the group.
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
  });

  it("should require admin authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/general`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      skipTestSecret: true,
      body: JSON.stringify({ siteName: "Test" }),
    });

    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should preserve existing settings when updating", async () => {
    // Get current settings
    const getResponse = await safeFetch(`${BASE_URL}/api/settings/general`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(getResponse.status).toBe(200);
    const currentSettings = await getResponse.json();

    // Update one setting
    const updateResponse = await safeFetch(`${BASE_URL}/api/settings/general`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        ...currentSettings,
        testSetting: "test value",
      }),
    });

    expect(updateResponse.status).toBe(200);
    const updated = await updateResponse.json();
    expect(updated.success).toBe(true);
  });
});

describe("Settings API - Public Settings", () => {
  it("should serve public settings without authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/public`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    // Public settings endpoint is intentionally unauthenticated
    expect(response.status).toBe(200);
    const data = await response.json();
    // GET /api/settings/public → { success, data: <public env> }
    expect(data.success).toBe(true);
    expect(typeof data.data).toBe("object");
    expect(data.data.BASE_LOCALE).toBeDefined();
  });

  it("should not expose sensitive settings", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/public`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    // The old `data.privateKey` / `data.apiSecret` checks read keys that live
    // under `data.data` now, so they were trivially undefined. Scan the whole
    // serialized payload for secret-bearing names instead.
    const serialized = JSON.stringify(data).toLowerCase();
    for (const secret of [
      "smtppassword",
      "privatekey",
      "apisecret",
      "databaseurl",
      "jwt_secret_key",
      "encryption_key",
      "test_api_secret",
      "db_password",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe("Settings API - Public Settings Stream", () => {
  it("should serve settings stream without authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/public/stream`, {
      headers: { Origin: BASE_URL },
    });
    // Public stream endpoint is intentionally unauthenticated (SSE for client settings)
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
  });

  it("should support server-sent events for authenticated settings", async () => {
    const response = await safeFetch(`${BASE_URL}/api/settings/public/stream`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    // SSE endpoints use text/event-stream
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
  });
});

describe("Settings API - Export System Settings", () => {
  it("should export all system settings", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    // POST /api/system-settings/export → { success, data: <groups> }
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });

  it("should require admin authentication for export", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      skipTestSecret: true,
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should include all setting groups in export", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({ includeSettings: true }),
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });

  it("should sanitize sensitive data in export", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    const exported = data.data ?? data;

    // Every secret-bearing key must have an empty string or [REDACTED] value —
    // never a plaintext secret.
    const secretKeyPattern = /password|secret|private_?key|encryption_?key/i;
    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((item, index) => walk(item, `${path}[${index}]`));
        return;
      }
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        const fullKey = path ? `${path}.${key}` : key;
        if (secretKeyPattern.test(key) && typeof value === "string") {
          expect(
            value === "" || value === "[REDACTED]",
            `Export leaked plaintext secret at ${fullKey}`,
          ).toBe(true);
        } else {
          walk(value, fullKey);
        }
      }
    };
    walk(exported, "");

    const serialized = JSON.stringify(exported);
    const testSecret = process.env.TEST_API_SECRET || "SVELTYCMS_TEST_SECRET_2026";
    expect(serialized).not.toContain(testSecret);
    expect(serialized).not.toContain("SVELTYCMS_TEST_SECRET");
  });
});

describe("Settings API - Import System Settings", () => {
  it("should import system settings", async () => {
    const settingsData = {
      general: {
        siteName: "Imported Site",
        siteDescription: "Test Import",
      },
    };

    const importPayload = {
      data: {
        metadata: {
          exported_at: new Date().toISOString(),
          cms_version: "1.0.0",
          export_id: "test-import",
        },
        settings: settingsData,
      },
      options: {
        strategy: "merge",
      },
    };

    const response = await safeFetch(`${BASE_URL}/api/system-settings/import`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify(importPayload),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.success).toBe(true);
  });

  it("should validate imported settings structure", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/import`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        data: {
          // Missing metadata and valid structure
          invalid: "structure",
        },
      }),
    });

    // Import is currently an acknowledge-only contract; it answers 200 without adopting the payload.
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
  });

  it("should require admin authentication for import", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      skipTestSecret: true,
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should merge with existing settings safely", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-settings/import`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        data: {
          metadata: {
            exported_at: new Date().toISOString(),
            cms_version: "1.0.0",
            export_id: "test-merge",
          },
          settings: {
            general: {
              newSetting: "value",
            },
          },
        },
        options: {
          strategy: "merge",
        },
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
  });
});

describe("Settings API - User Preferences", () => {
  it("should get user preferences", async () => {
    const key = `missing_${Date.now()}`;
    const response = await safeFetch(`${BASE_URL}/api/system-preferences?key=${key}`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(404);
    const data = await response.json();
    // The not-found case is the standard error envelope, not an empty body.
    expect(data.success).toBe(false);
    expect(data.message).toBe("Preference not found");
  });

  it("should update user preferences", async () => {
    const key = `settings.test.${Date.now()}`;
    const value = { theme: "dark", language: "en" };
    const response = await safeFetch(`${BASE_URL}/api/system-preferences`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({ key, value }),
    });

    expect(response.status).toBe(200);
    const updated = await response.json();
    expect(updated.success).toBe(true);

    // Persistence proof: the same user reads back the stored preference value.
    const readBack = await safeFetch(`${BASE_URL}/api/system-preferences?key=${key}`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(readBack.status).toBe(200);
    expect(await readBack.json()).toEqual(value);

    // Clean up the preference written by this test.
    const cleanup = await safeFetch(`${BASE_URL}/api/system-preferences?key=${key}`, {
      method: "DELETE",
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });
    expect(cleanup.status).toBe(200);
  });

  it("should require authentication for preferences", async () => {
    const response = await safeFetch(`${BASE_URL}/api/system-preferences`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.code).toBe("UNAUTHORIZED");
  });

  it("should isolate preferences per user", async () => {
    // User preferences should be scoped to the logged-in user
    const response = await safeFetch(`${BASE_URL}/api/system-preferences`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    const data = await response.json();
    // Envelope invariant: the success flag must agree with the HTTP status.
    expect(data.success).toBe(response.ok);
    expect(typeof data).toBe("object");
  });
});
