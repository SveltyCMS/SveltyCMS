/**
 * @file tests/integration/api/ops-migrations-transfer-security.test.ts
 * @description Integration security tests for `/api/migrations/*`, `/api/content-export/*`,
 * `/api/content-import/*`, standalone `POST /api/plugins/toggle`, and standalone
 * `POST /api/migration/import` over real HTTP.
 *
 * Features:
 * - Unauthenticated `401` and editor `403` guards across migrations and content-transfer namespaces
 * - Migrations admin status/history reads (`200`), validation (`400`), and missing-resource (`404`)
 * - Content export/import job/download `404` checks and `POST /api/content-import/apply {}` `400`
 *   (pins the Wave 4 `content-transfer.ts` error-handling fix against `500` swallowing)
 * - Standalone `POST /api/plugins/toggle` auth (`401`), RBAC (`403`), CSRF (`403`), validation (`400`), and `404`
 * - Standalone `POST /api/migration/import` CSRF (`403`), auth (`401`), RBAC (`403`), and empty FormData (`400`)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  authJson,
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import { expectErrorEnvelope, isJsonRecord, type JsonRecord } from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();
const STAMP = Date.now().toString(36);
const CROSS_ORIGIN = "https://evil.example";

const EDITOR_USER = {
  email: `ops-mig-editor-${STAMP}@example.com`,
  password: "EditorPass456!",
  username: `ops-mig-editor-${STAMP}`,
  role: "editor",
} as const;

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

const FORBIDDEN = {
  status: 403,
  code: "FORBIDDEN",
} as const;

let adminCookie = "";
let adminCsrfToken = "";
let editorCookie = "";
let editorCsrfToken = "";

/** Extract the plain-name `csrf_token` value from a serialized Cookie header. */
function extractCsrfToken(cookieHeader: string): string {
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name === "csrf_token" || name === "__Host-csrf_token") {
      return decodeURIComponent(trimmed.slice(eqIdx + 1));
    }
  }
  return "";
}

/** Issue a real HTTP request without `x-test-secret` so hooks/auth/RBAC/CSRF run unbypassed. */
async function sendRaw(
  method: string,
  routePath: string,
  options: {
    cookie?: string;
    body?: unknown;
    formData?: FormData;
    origin?: string;
    referer?: string;
    csrfToken?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: options.origin ?? BASE_URL,
    Referer: options.referer ?? (options.origin ? `${options.origin}/` : `${BASE_URL}/`),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.csrfToken) headers["X-CSRF-Token"] = options.csrfToken;

  let body: BodyInit | undefined;
  if (options.formData !== undefined) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  return safeFetch(`${BASE_URL}${routePath}`, {
    method,
    headers,
    skipTestSecret: true,
    body,
  });
}

function expectFalseEnvelope(
  result: { status: number; body: unknown },
  expectedStatus: number,
  label: string,
): JsonRecord {
  const body = isJsonRecord(result.body) ? result.body : {};
  const serialized = JSON.stringify(body).slice(0, 400);
  expect(result.status, `${label}: status; body=${serialized}`).toBe(expectedStatus);
  expect(body.success, `${label}: success=false; body=${serialized}`).toBe(false);
  return body;
}

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();
  expect(adminCookie.length, "admin session cookie must be non-empty").toBeGreaterThan(0);
  adminCsrfToken = extractCsrfToken(adminCookie);

  const seeded = await testingAction("seed", EDITOR_USER);
  expect(seeded?.success, `seed editor: ${JSON.stringify(seeded)}`).toBe(true);

  const editorLogin = await loginAs(EDITOR_USER.email, EDITOR_USER.password);
  expect(editorLogin.status, "editor login must succeed").toBe(200);
  expect(editorLogin.cookie, "editor session cookie").toMatch(/auth_sessions/i);
  editorCookie = editorLogin.cookie;
  editorCsrfToken = extractCsrfToken(editorCookie);
}, 180_000);

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("/api/migrations/* security & validation", () => {
  const gatedRoutes: ReadonlyArray<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }> = [
    { method: "GET", path: "/api/migrations/status" },
    { method: "GET", path: "/api/migrations/history" },
    { method: "POST", path: "/api/migrations/plan", body: { collectionName: "__missing_col__" } },
    { method: "POST", path: "/api/migrations/apply", body: { planId: "__missing_plan__" } },
  ];

  it.each(gatedRoutes)(
    "rejects unauthenticated $method $path with 401 UNAUTHORIZED",
    async (tc) => {
      const res = await sendRaw(tc.method, tc.path, { body: tc.body });
      await expectErrorEnvelope(res, AUTH_REQUIRED, `unauth ${tc.method} ${tc.path}`);
    },
  );

  it.each(gatedRoutes)("denies editor $method $path with 403 FORBIDDEN", async (tc) => {
    const res = await sendRaw(tc.method, tc.path, { cookie: editorCookie, body: tc.body });
    await expectErrorEnvelope(res, FORBIDDEN, `editor ${tc.method} ${tc.path}`);
  });

  it("allows admin GET /api/migrations/status → 200", async () => {
    const res = await authGet("/api/migrations/status", adminCookie, { skipTestSecret: true });
    expect(res.status, `status body=${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    expect(isJsonRecord(res.body)).toBe(true);
    expect((res.body as JsonRecord).success).toBe(true);
  });

  it("allows admin GET /api/migrations/history → 200", async () => {
    const res = await authGet("/api/migrations/history", adminCookie, { skipTestSecret: true });
    expect(res.status, `history body=${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    expect(isJsonRecord(res.body)).toBe(true);
    expect((res.body as JsonRecord).success).toBe(true);
  });

  it("returns 400 for admin POST /api/migrations/plan with empty body", async () => {
    const res = await authJson("POST", "/api/migrations/plan", adminCookie, {});
    const body = expectFalseEnvelope(res, 400, "admin POST /api/migrations/plan {}");
    expect(String(body.message ?? "")).toMatch(/collectionName is required/i);
  });

  it("returns 404 for admin POST /api/migrations/plan with unknown collectionName", async () => {
    const res = await authJson("POST", "/api/migrations/plan", adminCookie, {
      collectionName: "__missing_col__",
    });
    const body = expectFalseEnvelope(res, 404, "admin POST /api/migrations/plan unknown");
    expect(String(body.message ?? "")).toMatch(/not found/i);
  });

  it("returns 400 for admin POST /api/migrations/apply with empty body", async () => {
    const res = await authJson("POST", "/api/migrations/apply", adminCookie, {});
    const body = expectFalseEnvelope(res, 400, "admin POST /api/migrations/apply {}");
    expect(String(body.message ?? "")).toMatch(/plan.*required/i);
  });

  it("returns 404 for admin POST /api/migrations/apply with unknown planId", async () => {
    const res = await authJson("POST", "/api/migrations/apply", adminCookie, {
      planId: "__missing_plan__",
    });
    const body = expectFalseEnvelope(res, 404, "admin POST /api/migrations/apply unknown planId");
    expect(String(body.message ?? "")).toMatch(/not found/i);
  });

  it("returns 400 for admin POST /api/migrations/verify with empty body", async () => {
    const res = await authJson("POST", "/api/migrations/verify", adminCookie, {});
    const body = expectFalseEnvelope(res, 400, "admin POST /api/migrations/verify {}");
    expect(String(body.message ?? "")).toMatch(/planId is required/i);
  });
});

describe("/api/content-export/* & /api/content-import/* security & validation", () => {
  const gatedRoutes: ReadonlyArray<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }> = [
    { method: "POST", path: "/api/content-export/execute", body: {} },
    { method: "POST", path: "/api/content-export/run", body: {} },
    { method: "GET", path: "/api/content-export/jobs/__missing__" },
    { method: "POST", path: "/api/content-import/apply", body: { planId: "__missing__" } },
  ];

  it.each(gatedRoutes)(
    "rejects unauthenticated $method $path with 401 UNAUTHORIZED",
    async (tc) => {
      const res = await sendRaw(tc.method, tc.path, { body: tc.body });
      await expectErrorEnvelope(res, AUTH_REQUIRED, `unauth ${tc.method} ${tc.path}`);
    },
  );

  it.each(gatedRoutes)("denies editor $method $path with 403 FORBIDDEN", async (tc) => {
    const res = await sendRaw(tc.method, tc.path, { cookie: editorCookie, body: tc.body });
    await expectErrorEnvelope(res, FORBIDDEN, `editor ${tc.method} ${tc.path}`);
  });

  it("returns 404 for admin GET /api/content-export/jobs/__missing__", async () => {
    const res = await authGet("/api/content-export/jobs/__missing__", adminCookie, {
      skipTestSecret: true,
    });
    expectFalseEnvelope(res, 404, "admin GET /api/content-export/jobs/__missing__");
  });

  it("returns 404 for admin GET /api/content-export/download/__missing__", async () => {
    const res = await authGet("/api/content-export/download/__missing__", adminCookie, {
      skipTestSecret: true,
    });
    expectFalseEnvelope(res, 404, "admin GET /api/content-export/download/__missing__");
  });

  it("returns 404 for admin GET /api/content-import/jobs/__missing__", async () => {
    const res = await authGet("/api/content-import/jobs/__missing__", adminCookie, {
      skipTestSecret: true,
    });
    expectFalseEnvelope(res, 404, "admin GET /api/content-import/jobs/__missing__");
  });

  it("returns 400 (not 500) for admin POST /api/content-import/apply with empty body", async () => {
    const res = await authJson("POST", "/api/content-import/apply", adminCookie, {});
    const body = expectFalseEnvelope(res, 400, "admin POST /api/content-import/apply {}");
    expect(String(body.message ?? "")).toMatch(/planId is required/i);
  });
});

describe("Standalone POST /api/plugins/toggle security", () => {
  it("rejects unauthenticated requests with 401 UNAUTHORIZED", async () => {
    const res = await sendRaw("POST", "/api/plugins/toggle", {
      body: { pluginId: "nonexistent-plugin", enabled: true },
    });
    await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth POST /api/plugins/toggle");
  });

  it("denies editor requests with 403 FORBIDDEN", async () => {
    const res = await sendRaw("POST", "/api/plugins/toggle", {
      cookie: editorCookie,
      csrfToken: editorCsrfToken || undefined,
      body: { pluginId: "nonexistent-plugin", enabled: true },
    });
    await expectErrorEnvelope(res, FORBIDDEN, "editor POST /api/plugins/toggle");
  });

  it("rejects admin cross-origin request missing CSRF token with 403 CSRF_VIOLATION", async () => {
    const res = await sendRaw("POST", "/api/plugins/toggle", {
      cookie: adminCookie,
      origin: CROSS_ORIGIN,
      referer: `${CROSS_ORIGIN}/`,
      body: { pluginId: "nonexistent-plugin", enabled: true },
    });
    await expectErrorEnvelope(
      res,
      { status: 403, code: "CSRF_VIOLATION", message: /CSRF token required/i },
      "admin POST /api/plugins/toggle missing CSRF",
    );
  });

  it("rejects admin request with invalid pluginId slug with 400 INVALID_PLUGIN_ID", async () => {
    const res = await sendRaw("POST", "/api/plugins/toggle", {
      cookie: adminCookie,
      csrfToken: adminCsrfToken || undefined,
      body: { pluginId: "../bad-plugin", enabled: true },
    });
    await expectErrorEnvelope(
      res,
      { status: 400, code: "INVALID_PLUGIN_ID" },
      "admin POST /api/plugins/toggle invalid pluginId",
    );
  });

  it("returns 404 NOT_FOUND for admin request with unknown valid-slug pluginId", async () => {
    const res = await sendRaw("POST", "/api/plugins/toggle", {
      cookie: adminCookie,
      csrfToken: adminCsrfToken || undefined,
      body: { pluginId: "nonexistent-plugin-ops-sec", enabled: true },
    });
    await expectErrorEnvelope(
      res,
      { status: 404, code: "NOT_FOUND" },
      "admin POST /api/plugins/toggle unknown pluginId",
    );
  });
});

describe("Standalone POST /api/migration/import security", () => {
  it("rejects cross-origin request missing CSRF token with 403 before processing payload", async () => {
    // Use JSON content-type with admin cookie so the request bypasses SvelteKit's
    // form-only origin check and hits the handler's own validateCsrfForRequest() gate.
    const res = await sendRaw("POST", "/api/migration/import", {
      cookie: adminCookie,
      origin: CROSS_ORIGIN,
      referer: `${CROSS_ORIGIN}/`,
      body: {},
    });
    const text = await res.text();
    expect(res.status, `missing CSRF status=${res.status}; body=${text.slice(0, 300)}`).toBe(403);
    expect(text).toMatch(/Security violation: CSRF token required/i);
  });

  it("rejects cross-origin unauthenticated FormData request with 403", async () => {
    const form = new FormData();
    const res = await sendRaw("POST", "/api/migration/import", {
      origin: CROSS_ORIGIN,
      referer: `${CROSS_ORIGIN}/`,
      formData: form,
    });
    const text = await res.text();
    expect(
      res.status,
      `unauth cross-origin form status=${res.status}; body=${text.slice(0, 300)}`,
    ).toBe(403);
    expect(text).toMatch(/Cross-site|Security violation/i);
  });

  it("rejects valid CSRF + unauthenticated request with 401 UNAUTHORIZED", async () => {
    const form = new FormData();
    const res = await sendRaw("POST", "/api/migration/import", {
      formData: form,
    });
    await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth valid-CSRF POST /api/migration/import");
  });

  it("denies valid CSRF + editor request with 403 FORBIDDEN", async () => {
    const form = new FormData();
    const res = await sendRaw("POST", "/api/migration/import", {
      cookie: editorCookie,
      csrfToken: editorCsrfToken || undefined,
      formData: form,
    });
    await expectErrorEnvelope(res, FORBIDDEN, "editor valid-CSRF POST /api/migration/import");
  });

  it("returns 400 for valid CSRF + admin request with empty FormData", async () => {
    const form = new FormData();
    const res = await sendRaw("POST", "/api/migration/import", {
      cookie: adminCookie,
      csrfToken: adminCsrfToken || undefined,
      formData: form,
    });
    const text = await res.text();
    expect(
      res.status,
      `admin empty FormData status=${res.status}; body=${text.slice(0, 300)}`,
    ).toBe(400);
    expect(text).toBe("file and format required");
  });
});
