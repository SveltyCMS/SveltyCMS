/**
 * @file tests/integration/api/api-keys-security.test.ts
 * @description Integration security tests for the `/api/api-keys` machine-to-machine
 * credential lifecycle, RBAC enforcement, secret non-disclosure, Bearer authentication,
 * and immediate revocation over real HTTP.
 *
 * Features:
 * - Unauthenticated `GET`/`POST /api/api-keys` return `401 UNAUTHORIZED`
 * - Editor RBAC denial on `GET`/`POST /api/api-keys` (`403 FORBIDDEN`) without `x-test-secret`
 * - Admin `POST /api/api-keys` mints a `sck_...` secret once and omits `hash`
 * - Admin `GET /api/api-keys` returns metadata only and never echoes the raw secret or hash
 * - `Authorization: Bearer <rawKey>` authenticates `GET /api/collections` (`200`)
 * - Revoking via `DELETE /api/api-keys/:id` immediately blocks subsequent Bearer requests (`401`)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import {
  expectErrorEnvelope,
  expectExactStatus,
  expectRecordArrayField,
  expectStringField,
  isJsonRecord,
  readJsonBody,
  type JsonRecord,
} from "../helpers/negative-assertions";

const API = getApiBaseUrl();

const EDITOR_USER = {
  email: "api-keys-sec-editor@example.com",
  password: "EditorPass123!",
  username: "api_keys_sec_editor",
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

/**
 * Issue a real HTTP request without ever attaching `x-test-secret`, ensuring
 * the full authentication, RBAC, and API-key verification pipeline executes.
 */
async function httpRequest(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    bearer?: string;
    body?: unknown;
  } = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const url =
    method === "GET"
      ? `${API}${path}${path.includes("?") ? "&" : "?"}_=${Date.now()}`
      : `${API}${path}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: API,
    "Cache-Control": "no-cache",
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  return safeFetch(url, {
    method,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("API keys security, secret hygiene, Bearer auth, and revocation", () => {
  let adminCookie = "";
  let editorCookie = "";
  let createdKeyId = "";
  let createdKeyPrefix = "";
  let createdRawKey = "";
  const createdKeyIds: string[] = [];

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    // Warm the settings cache (JWT_SECRET_KEY) on a fresh harness process — same
    // pattern as user-extended.test.ts:843-847.
    await safeFetch(`${API}/dashboard/__data.json?x-sveltekit-invalidated=111`, {
      headers: { Accept: "application/json", Cookie: adminCookie },
      skipTestSecret: true,
    });

    const seeded = await testingAction("seed", {
      email: EDITOR_USER.email,
      password: EDITOR_USER.password,
      username: EDITOR_USER.username,
      role: EDITOR_USER.role,
    });
    expect(seeded?.success, `seed editor: ${JSON.stringify(seeded)}`).toBe(true);

    const editorLogin = await loginAs(EDITOR_USER.email, EDITOR_USER.password);
    expect(editorLogin.status, "editor login").toBe(200);
    editorCookie = editorLogin.cookie;
    expect(editorCookie.length).toBeGreaterThan(0);
  }, 120_000);

  afterAll(async () => {
    if (adminCookie) {
      for (const id of createdKeyIds) {
        await httpRequest(`/api/api-keys/${encodeURIComponent(id)}`, {
          method: "DELETE",
          cookie: adminCookie,
        }).catch(() => undefined);
      }
    }
    await cleanupTestDatabase();
  });

  describe("unauthenticated and RBAC boundaries", () => {
    it("denies unauthenticated GET and POST /api/api-keys with 401 UNAUTHORIZED", async () => {
      const getRes = await httpRequest("/api/api-keys");
      await expectErrorEnvelope(getRes, AUTH_REQUIRED, "unauth GET /api/api-keys");

      const postRes = await httpRequest("/api/api-keys", {
        method: "POST",
        body: { name: "unauth-key", permissions: ["collections:read"] },
      });
      await expectErrorEnvelope(postRes, AUTH_REQUIRED, "unauth POST /api/api-keys");
    });

    it("denies editor GET and POST /api/api-keys with 403 FORBIDDEN", async () => {
      const getRes = await httpRequest("/api/api-keys", {
        cookie: editorCookie,
      });
      await expectErrorEnvelope(getRes, FORBIDDEN, "editor GET /api/api-keys");

      const postRes = await httpRequest("/api/api-keys", {
        method: "POST",
        cookie: editorCookie,
        body: { name: "editor-key", permissions: ["collections:read"] },
      });
      await expectErrorEnvelope(postRes, FORBIDDEN, "editor POST /api/api-keys");
    });
  });

  describe("lifecycle, secret non-disclosure, Bearer authentication, and revocation", () => {
    it("creates an API key as admin and returns the raw sck_ secret exactly once without hash", async () => {
      const res = await httpRequest("/api/api-keys", {
        method: "POST",
        cookie: adminCookie,
        body: {
          name: "security-lifecycle-key",
          permissions: ["api:collections", "collections:read"],
          scopes: ["read"],
        },
      });
      const body = await expectExactStatus(res, 201, "admin POST /api/api-keys");
      expect(body.success).toBe(true);
      expect(isJsonRecord(body.data), "created API key data must be an object").toBe(true);
      if (!isJsonRecord(body.data)) return;

      const data: JsonRecord = body.data;
      createdKeyId = expectStringField(data, "_id", "created API key");
      createdKeyPrefix = expectStringField(data, "prefix", "created API key");
      createdRawKey = expectStringField(data, "key", "created API key");
      const apiKeyAlias = expectStringField(data, "apiKey", "created API key");

      expect(createdKeyId.length).toBeGreaterThan(0);
      createdKeyIds.push(createdKeyId);

      expect(createdRawKey.startsWith("sck_"), "raw key must use sck_ prefix").toBe(true);
      expect(createdRawKey.length).toBeGreaterThan(30);
      expect(apiKeyAlias).toBe(createdRawKey);
      expect(createdKeyPrefix).toBe(createdRawKey.slice(0, 12));
      expect("hash" in data, "API key response must never expose hash").toBe(false);
    });

    it("lists API key metadata without echoing the raw secret or hash", async () => {
      expect(createdKeyId.length, "precondition: key created").toBeGreaterThan(0);
      expect(createdRawKey.length, "precondition: raw key captured").toBeGreaterThan(0);

      const res = await httpRequest("/api/api-keys", { cookie: adminCookie });
      const body = await expectExactStatus(res, 200, "admin GET /api/api-keys");
      expect(body.success).toBe(true);

      const serialized = JSON.stringify(body);
      expect(serialized, "GET /api/api-keys must never echo the raw sck_ secret").not.toContain(
        createdRawKey,
      );

      const items = expectRecordArrayField(body, "data", "admin GET /api/api-keys");
      const match = items.find((item) => item._id === createdKeyId);
      expect(match, "created API key must appear in admin listing").toBeDefined();
      if (!match) return;

      expect(match.prefix).toBe(createdKeyPrefix);
      expect(match.name).toBe("security-lifecycle-key");
      expect("hash" in match, "listed API key must never expose hash").toBe(false);
      expect("key" in match, "listed API key must never expose raw key").toBe(false);
      expect("apiKey" in match, "listed API key must never expose raw apiKey").toBe(false);
    });

    it("authenticates GET /api/collections via Authorization: Bearer <rawKey> without cookies", async () => {
      expect(createdRawKey.length, "precondition: raw key captured").toBeGreaterThan(0);

      // Negative control: the endpoint requires authentication.
      const unauth = await httpRequest("/api/collections");
      await expectErrorEnvelope(unauth, AUTH_REQUIRED, "unauth GET /api/collections");

      const res = await httpRequest("/api/collections", {
        bearer: createdRawKey,
      });
      const body = await expectExactStatus(res, 200, "Bearer API key GET /api/collections");
      expect(body.success).toBe(true);
    });

    it("rejects Bearer requests with 401 immediately after admin revokes the key", async () => {
      expect(createdKeyId.length, "precondition: key created").toBeGreaterThan(0);
      expect(createdRawKey.length, "precondition: raw key captured").toBeGreaterThan(0);

      const revoked = await httpRequest(`/api/api-keys/${encodeURIComponent(createdKeyId)}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      const revokedBody = await expectExactStatus(revoked, 200, "admin DELETE /api/api-keys/:id");
      expect(revokedBody.success).toBe(true);
      expect(isJsonRecord(revokedBody.data) ? revokedBody.data.revoked : undefined).toBe(true);

      const afterRevoke = await httpRequest("/api/collections", {
        bearer: createdRawKey,
      });
      const afterBody = await readJsonBody(afterRevoke);
      expect(
        afterRevoke.status,
        `revoked Bearer key must return 401; body=${JSON.stringify(afterBody).slice(0, 400)}`,
      ).toBe(401);
      expect(afterBody.success).toBe(false);
      expect(afterBody.code).toBe("API_KEY_INVALID");
      expect(afterRevoke.headers.get("www-authenticate") ?? "").toContain("invalid_token");

      const listAfter = await httpRequest("/api/api-keys", {
        cookie: adminCookie,
      });
      const listAfterBody = await expectExactStatus(
        listAfter,
        200,
        "admin GET /api/api-keys after revoke",
      );
      const remaining = expectRecordArrayField(
        listAfterBody,
        "data",
        "admin GET /api/api-keys after revoke",
      );
      expect(remaining.some((item) => item._id === createdKeyId)).toBe(false);
    });
  });
});
