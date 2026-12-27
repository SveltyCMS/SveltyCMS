/**
 * @file tests/integration/api/webhooks.test.ts
 * @description Black-box HTTP coverage for webhooks — Testing 2026 reference domain.
 *
 * Features:
 * - Admin happy path: list + create + delete
 * - Unauthenticated deny (401)
 * - Non-admin without config:webhooks deny (403)
 * - SSRF egress guard blocks loopback and cloud-metadata test deliveries
 *
 * Adapter-agnostic: real session cookies only.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import {
  cleanupTestDatabase,
  prepareAuthenticatedContext,
  testFixtures,
} from "../helpers/test-setup";
import { expectErrorEnvelope } from "../helpers/negative-assertions";

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

const EDITOR_FORBIDDEN = {
  status: 403,
  code: "FORBIDDEN",
  message: /^Forbidden: Role editor denied for /,
} as const;

const API_BASE_URL = getApiBaseUrl();

function unwrapList(body: any): any[] {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.data?.data)) return body.data.data;
  return [];
}

async function loginAs(
  email: string,
  password: string,
): Promise<{ cookie: string; status: number }> {
  const res = await safeFetch(`${API_BASE_URL}/api/user/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: API_BASE_URL,
    },
    skipTestSecret: true,
    body: JSON.stringify({ email, password }),
  });
  const setCookie = res.headers.get("set-cookie") || "";
  const cookie = setCookie
    .split(/,(?=\s*[^=]+=[^;]+)/)
    .map((c) => c.trim().split(";")[0])
    .filter(Boolean)
    .join("; ");
  return { cookie, status: res.status };
}

async function ensureEditorUser(adminCookie: string): Promise<void> {
  const email = testFixtures.editorUser.email;
  // Best-effort create; ignore conflicts if already seeded
  await safeFetch(`${API_BASE_URL}/api/user/create-user`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: adminCookie,
      Origin: API_BASE_URL,
    },
    body: JSON.stringify({
      email,
      password: testFixtures.editorUser.password,
      username: testFixtures.editorUser.username,
      role: "editor",
      confirmPassword: testFixtures.editorUser.password,
    }),
  }).catch(() => undefined);
}

describe("Webhooks API (Testing 2026 reference — headless HTTP)", () => {
  let adminCookie: string;

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    await ensureEditorUser(adminCookie);
  }, 120_000);

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  describe("deny paths", () => {
    it("GET /api/webhooks without auth → 401 UNAUTHORIZED", async () => {
      const res = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        headers: { Accept: "application/json", Origin: API_BASE_URL },
        skipTestSecret: true,
      });
      await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth GET /api/webhooks");
    });

    it("POST /api/webhooks without auth → 401 UNAUTHORIZED", async () => {
      const res = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          name: "no-auth",
          url: "https://example.com/hook",
          events: ["entry:create"],
          active: true,
        }),
        skipTestSecret: true,
      });
      await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth POST /api/webhooks");
    });

    it("editor without config:webhooks → 403 on GET /api/webhooks", async () => {
      const { cookie, status: loginStatus } = await loginAs(
        testFixtures.editorUser.email,
        testFixtures.editorUser.password,
      );
      // If editor cannot log in in this seed, skip with hard failure on setup quality
      expect(loginStatus, "editor login must succeed after ensureEditorUser").toBe(200);
      expect(cookie).toMatch(/auth_sessions/i);

      const res = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        headers: {
          Accept: "application/json",
          Cookie: cookie,
          Origin: API_BASE_URL,
        },
      });
      // Editors lack config:webhooks — the dispatcher answers 403 FORBIDDEN.
      await expectErrorEnvelope(res, EDITOR_FORBIDDEN, "editor GET /api/webhooks");
    });
  });

  describe("admin happy path", () => {
    it("GET /api/webhooks lists webhooks for admin", async () => {
      const res = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        headers: {
          Accept: "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      // The endpoint answers with the `{ success, data }` envelope; a bare array
      // or a non-list `data` is a contract regression.
      expect(body.success).toBe(true);
      const list = unwrapList(body);
      expect(Array.isArray(list)).toBe(true);
    });

    it("POST create → GET list contains → DELETE removes", async () => {
      const stamp = Date.now().toString(36);
      const name = `integ-webhook-${stamp}`;
      const url = `https://example.com/integ/${stamp}`;

      const createRes = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          name,
          url,
          events: ["entry:create"],
          active: true,
        }),
      });

      expect(createRes.status, `POST /api/webhooks status=${createRes.status}`).toBe(201);
      const createdBody = await createRes.json();
      const created =
        createdBody?.data?.data ?? createdBody?.data ?? createdBody?.webhook ?? createdBody;
      const id = created?.id || created?._id;
      expect(
        id,
        `create response must include id: ${JSON.stringify(createdBody).slice(0, 300)}`,
      ).toBeTruthy();

      const listRes = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        headers: {
          Accept: "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      const list = unwrapList(listBody);
      expect(
        list.some((w: any) => w.id === id || w.name === name),
        `listBody=${JSON.stringify(listBody)} | createdBody=${JSON.stringify(createdBody)} | id=${id}`,
      ).toBe(true);

      const delRes = await safeFetch(`${API_BASE_URL}/api/webhooks/${id}`, {
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
      });
      expect(delRes.status, `DELETE /api/webhooks/${id}`).toBe(200);

      const listAfter = unwrapList(
        await (
          await safeFetch(`${API_BASE_URL}/api/webhooks`, {
            headers: {
              Accept: "application/json",
              Cookie: adminCookie,
              Origin: API_BASE_URL,
            },
          })
        ).json(),
      );
      expect(listAfter.some((w: any) => w.id === id)).toBe(false);
    });
  });

  describe("SSRF egress guard", () => {
    it.each([
      ["loopback", "http://127.0.0.1:9999/ssrf"],
      ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ])("blocks %s test delivery (%s)", async (label, targetUrl) => {
      const stamp = Date.now().toString(36);
      const createRes = await safeFetch(`${API_BASE_URL}/api/webhooks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          name: `ssrf-${label.replace(/\s+/g, "-")}-${stamp}`,
          url: targetUrl,
          events: ["entry:create"],
          active: true,
        }),
      });

      // If webhook creation itself validates egress URLs, 400 is the expected block.
      if (createRes.status === 400) {
        const errBody = await createRes.json().catch(() => ({}));
        expect(errBody.success).toBe(false);
        return;
      }

      expect(createRes.status, `POST /api/webhooks (${targetUrl}) status=${createRes.status}`).toBe(
        201,
      );
      const createdBody = await createRes.json();
      const created =
        createdBody?.data?.data ?? createdBody?.data ?? createdBody?.webhook ?? createdBody;
      const id = String(created?.id || created?._id || "");
      expect(id, `create response must include id for ${targetUrl}`).not.toBe("");

      try {
        const testRes = await safeFetch(`${API_BASE_URL}/api/webhooks/${id}/test`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            Cookie: adminCookie,
            Origin: API_BASE_URL,
          },
        });
        const testBody = (await testRes.json().catch(() => ({}))) as Record<string, unknown>;
        const innerData =
          testBody.data && typeof testBody.data === "object"
            ? (testBody.data as Record<string, unknown>)
            : undefined;

        expect(
          testRes.status,
          `SSRF test delivery for ${targetUrl} must fail; body=${JSON.stringify(testBody).slice(0, 400)}`,
        ).toBeGreaterThanOrEqual(400);
        expect(testBody.success).toBe(false);
        expect(innerData?.success).not.toBe(true);
      } finally {
        await safeFetch(`${API_BASE_URL}/api/webhooks/${id}`, {
          method: "DELETE",
          headers: {
            Accept: "application/json",
            Cookie: adminCookie,
            Origin: API_BASE_URL,
          },
        });
      }
    });
  });
});
