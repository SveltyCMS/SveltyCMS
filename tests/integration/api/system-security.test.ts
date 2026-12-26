/**
 * @file tests/integration/api/system-security.test.ts
 * @description Integration security tests for system setup gating, admin-only mutations,
 * and real-database GDPR operations.
 *
 * Features:
 * - Post-setup gating: /api/setup/* returns 403 SETUP_ALREADY_COMPLETE and /setup redirects to /login
 * - Editor RBAC: 403 FORBIDDEN on admin-only settings, system-settings, theme, config, and system mutations
 * - GDPR: unauthenticated 401, cross-user IDOR 403, self export, self anonymize, and self erase
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  authJson,
  getApiBaseUrl,
  loginAs,
  safeFetch,
  waitForServer,
} from "../helpers/server";
import {
  cleanupTestDatabase,
  prepareAuthenticatedContext,
  testingAction,
  testFixtures,
} from "../helpers/test-setup";
import {
  expectErrorEnvelope,
  expectErrorResult,
  expectExactStatus,
  isJsonRecord,
} from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();
const STAMP = Date.now().toString(36);

const EDITOR_USER = {
  email: testFixtures.editorUser.email,
  password: testFixtures.editorUser.password,
  username: testFixtures.editorUser.username,
  role: "editor",
} as const;

const GDPR_ANON_USER = {
  email: `gdpr-anon-${STAMP}@example.com`,
  password: "GdprUserPass123!",
  username: `gdpr-anon-${STAMP}`,
  role: "user",
} as const;

const GDPR_ERASE_USER = {
  email: `gdpr-erase-${STAMP}@example.com`,
  password: "GdprErasePass123!",
  username: `gdpr-erase-${STAMP}`,
  role: "user",
} as const;

let adminCookie = "";
let adminUserId = "";
let editorCookie = "";
let gdprAnonCookie = "";
let gdprAnonUserId = "";
let gdprEraseCookie = "";
let gdprEraseUserId = "";

function extractUserRecord(body: unknown): Record<string, unknown> {
  if (!isJsonRecord(body)) return {};
  const level1 = isJsonRecord(body.data) ? body.data : body;
  const level2 = isJsonRecord(level1.data) ? level1.data : level1;
  return level2;
}

async function fetchSelfUserId(cookie: string, label: string): Promise<string> {
  const res = await authGet("/api/auth", cookie);
  expect(res.status, `${label}: GET /api/auth`).toBe(200);
  const user = extractUserRecord(res.body);
  const id = String(user._id ?? user.id ?? "");
  expect(id, `${label}: session user must include _id`).not.toBe("");
  return id;
}

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();
  adminUserId = await fetchSelfUserId(adminCookie, "admin");

  await testingAction("seed", EDITOR_USER);
  const editorLogin = await loginAs(EDITOR_USER.email, EDITOR_USER.password);
  expect(editorLogin.status, "editor login must succeed").toBe(200);
  expect(editorLogin.cookie, "editor session cookie").toMatch(/auth_sessions/i);
  editorCookie = editorLogin.cookie;

  await testingAction("seed", GDPR_ANON_USER);
  const anonLogin = await loginAs(GDPR_ANON_USER.email, GDPR_ANON_USER.password);
  expect(anonLogin.status, "gdpr anonymize user login must succeed").toBe(200);
  expect(anonLogin.cookie, "gdpr anonymize user cookie").toMatch(/auth_sessions/i);
  gdprAnonCookie = anonLogin.cookie;
  gdprAnonUserId = await fetchSelfUserId(gdprAnonCookie, "gdpr-anon");

  await testingAction("seed", GDPR_ERASE_USER);
  const eraseLogin = await loginAs(GDPR_ERASE_USER.email, GDPR_ERASE_USER.password);
  expect(eraseLogin.status, "gdpr erase user login must succeed").toBe(200);
  expect(eraseLogin.cookie, "gdpr erase user cookie").toMatch(/auth_sessions/i);
  gdprEraseCookie = eraseLogin.cookie;
  gdprEraseUserId = await fetchSelfUserId(gdprEraseCookie, "gdpr-erase");
}, 180_000);

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("Post-setup gating", () => {
  it("blocks /api/setup/status with 403 SETUP_ALREADY_COMPLETE", async () => {
    const res = await safeFetch(`${BASE_URL}/api/setup/status`, {
      headers: { Accept: "application/json", Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe("SETUP_ALREADY_COMPLETE");
    expect(body.error).toBe("Setup already complete");
  });

  it("blocks /api/setup/seed-db with 403 SETUP_ALREADY_COMPLETE", async () => {
    const res = await safeFetch(`${BASE_URL}/api/setup/seed-db`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({}),
      skipTestSecret: true,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe("SETUP_ALREADY_COMPLETE");
    expect(body.error).toBe("Setup already complete");
  });

  it("blocks /api/setup/complete with 403 SETUP_ALREADY_COMPLETE", async () => {
    const res = await safeFetch(`${BASE_URL}/api/setup/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({}),
      skipTestSecret: true,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe("SETUP_ALREADY_COMPLETE");
    expect(body.error).toBe("Setup already complete");
  });

  it("redirects GET /setup to /login when setup is complete", async () => {
    const res = await safeFetch(`${BASE_URL}/setup`, {
      redirect: "manual",
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(res.status, `GET /setup status=${res.status}`).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location, `GET /setup Location=${location}`).toMatch(/\/login(\?|$)/);
  });
});

describe("Editor 403 on admin mutations", () => {
  const cases: ReadonlyArray<{
    method: string;
    path: string;
    body: Record<string, unknown>;
  }> = [
    { method: "PUT", path: "/api/settings/site", body: { SITE_NAME: "Forbidden Update" } },
    { method: "PUT", path: "/api/settings/general", body: { siteName: "Forbidden Update" } },
    { method: "POST", path: "/api/system-settings/export", body: {} },
    { method: "POST", path: "/api/system-settings/import", body: { data: { settings: {} } } },
    {
      method: "POST",
      path: "/api/theme/update-theme",
      body: { themeId: "default", customCss: "body {}" },
    },
    { method: "POST", path: "/api/theme/set-default", body: { themeId: "default" } },
    { method: "POST", path: "/api/config/export", body: {} },
    { method: "POST", path: "/api/config/apply", body: { planId: "nonexistent-plan" } },
    { method: "POST", path: "/api/system/reinitialize", body: { force: false } },
    { method: "POST", path: "/api/system/refresh", body: {} },
  ];

  it.each(cases)(
    "denies editor $method $path with 403 FORBIDDEN",
    async ({ method, path, body }) => {
      const res = await authJson(method, path, editorCookie, body);
      expectErrorResult(res, { status: 403, code: "FORBIDDEN" }, `editor ${method} ${path}`);
    },
  );
});

describe("POST /api/gdpr (real DB)", () => {
  it("rejects unauthenticated requests with 401 UNAUTHORIZED", async () => {
    const res = await safeFetch(`${BASE_URL}/api/gdpr`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({ action: "export", userId: adminUserId }),
      skipTestSecret: true,
    });
    await expectErrorEnvelope(res, { status: 401, code: "UNAUTHORIZED" }, "unauth POST /api/gdpr");
  });

  it.each(["export", "anonymize", "erase"] as const)(
    "blocks editor IDOR targeting admin userId on %s with 403 FORBIDDEN",
    async (action) => {
      const res = await authJson("POST", "/api/gdpr", editorCookie, {
        action,
        userId: adminUserId,
        reason: "idor-probe",
      });
      expectErrorResult(
        res,
        { status: 403, code: "FORBIDDEN" },
        `editor GDPR ${action} targeting admin`,
      );
    },
  );

  it("allows disposable user self export containing their email", async () => {
    const res = await authJson("POST", "/api/gdpr", gdprAnonCookie, {
      action: "export",
      userId: gdprAnonUserId,
    });
    expect(res.status, `GDPR self export body=${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(JSON.stringify(res.body)).toContain(GDPR_ANON_USER.email);
  });

  it("allows disposable user self anonymize and persists anonymized state", async () => {
    const res = await authJson("POST", "/api/gdpr", gdprAnonCookie, {
      action: "anonymize",
      userId: gdprAnonUserId,
      reason: "integration-test-anonymize",
    });
    expect(res.status, `GDPR self anonymize body=${JSON.stringify(res.body).slice(0, 300)}`).toBe(
      200,
    );
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.anonymized).toBe(true);

    const readRes = await safeFetch(`${BASE_URL}/api/user/${gdprAnonUserId}`, {
      headers: { Accept: "application/json", Cookie: adminCookie, Origin: BASE_URL },
    });
    const readBody = await expectExactStatus(readRes, 200, "admin read anonymized user");
    const userRecord = extractUserRecord(readBody);
    const email = String(userRecord.email ?? "");
    expect(email).not.toBe(GDPR_ANON_USER.email);
    expect(email).toMatch(/^deleted-.*@anonymized\.sveltycms\.com$/);
  });

  it("allows second disposable user self erase and rejects old cookie and login with 401", async () => {
    const res = await authJson("POST", "/api/gdpr", gdprEraseCookie, {
      action: "erase",
      userId: gdprEraseUserId,
      reason: "integration-test-erase",
    });
    expect(res.status, `GDPR self erase body=${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.erased).toBe(true);

    const oldCookieRes = await safeFetch(`${BASE_URL}/api/gdpr`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: gdprEraseCookie,
        Origin: BASE_URL,
      },
      body: JSON.stringify({ action: "export", userId: gdprEraseUserId }),
    });
    await expectErrorEnvelope(
      oldCookieRes,
      { status: 401, code: "UNAUTHORIZED" },
      "erased user old cookie POST /api/gdpr",
    );

    const relogin = await loginAs(GDPR_ERASE_USER.email, GDPR_ERASE_USER.password);
    expect(relogin.status, "erased user login must be rejected with 401").toBe(401);
  });
});
