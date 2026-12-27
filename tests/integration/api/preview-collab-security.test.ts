/**
 * @file tests/integration/api/preview-collab-security.test.ts
 * @description Integration security tests for Live Preview token authorization,
 * open-redirect guards, draft-mode cookie issuance, and Yjs collaboration ACL/payload
 * limits over real HTTP.
 *
 * Features:
 * - `/api/preview` missing token (400), forged token (401), unauth authorize (401)
 * - Admin `POST /api/preview/authorize` returns a signed `previewUrl` with `preview_token`
 * - Open-redirect guards reject `//evil.com`, `https://evil.com`, and `/\evil.com` (400)
 * - Valid handshake redirects (`307`) to `/?preview_token=...` and sets `HttpOnly` `cms_preview_token`
 * - `/api/collaboration/yjs` unauth (401), missing/injected `docId` (400), guest write (403),
 *   oversized `updateBase64` (>2 MiB) (413), and admin GET/POST success (200)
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
  expectStringField,
  isJsonRecord,
  type JsonRecord,
} from "../helpers/negative-assertions";

const API = getApiBaseUrl();
const COLLECTION = "preview_collab_security";
const MAX_YJS_UPDATE_BASE64_LENGTH = 2 * 1024 * 1024;

const SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  livePreview: true,
  fields: [
    {
      db_fieldName: "title",
      label: "Title",
      widget: { Name: "Input" },
      type: "string",
    },
    {
      db_fieldName: "slug",
      label: "Slug",
      widget: { Name: "Input" },
      type: "string",
    },
  ],
};

const GUEST_USER = {
  email: "preview-collab-guest@example.com",
  password: "GuestPass123!",
  username: "preview_collab_guest",
  role: "guest",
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

function rowOf(body: JsonRecord): JsonRecord {
  const data = body.data;
  if (isJsonRecord(data)) {
    return isJsonRecord(data.data) ? data.data : data;
  }
  return body;
}

function readSetCookies(response: Response): string[] {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

/**
 * Issue a real HTTP request without ever attaching `x-test-secret`, so the real
 * authentication, authorization, preview-token, and CSRF pipelines execute.
 */
async function httpRequest(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    redirect?: RequestRedirect;
  } = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: API,
    "Cache-Control": "no-cache",
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  return safeFetch(`${API}${path}`, {
    method,
    headers,
    redirect: options.redirect,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("Live Preview and Yjs collaboration security", () => {
  let adminCookie = "";
  let guestCookie = "";
  let entryId = "";
  let validPreviewToken = "";
  let validDocId = "";

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    const provisioned = await testingAction("create-collection", {
      schema: SCHEMA,
    });
    expect(provisioned?.success, JSON.stringify(provisioned)).toBe(true);

    const recompile = await httpRequest("/api/content-structure", {
      method: "POST",
      cookie: adminCookie,
      body: { action: "recompile" },
    });
    await expectExactStatus(recompile, 200, "recompile content structure");

    const created = await httpRequest(`/api/collections/${COLLECTION}`, {
      method: "POST",
      cookie: adminCookie,
      body: { title: "Preview Entry", slug: "preview-entry", status: "draft" },
    });
    const createdBody = await expectExactStatus(created, 201, "create preview fixture entry");
    entryId = expectStringField(rowOf(createdBody), "_id", "fixture entry");
    expect(entryId.length).toBeGreaterThan(0);
    validDocId = `entry:${COLLECTION}:${entryId}`;

    const seeded = await testingAction("seed", {
      email: GUEST_USER.email,
      password: GUEST_USER.password,
      username: GUEST_USER.username,
      role: GUEST_USER.role,
    });
    expect(seeded?.success, `seed guest: ${JSON.stringify(seeded)}`).toBe(true);

    const guestLogin = await loginAs(GUEST_USER.email, GUEST_USER.password);
    expect(guestLogin.status, "guest login").toBe(200);
    guestCookie = guestLogin.cookie;
    expect(guestCookie.length).toBeGreaterThan(0);
  }, 180_000);

  afterAll(async () => {
    if (adminCookie && entryId) {
      await httpRequest(`/api/collections/${COLLECTION}/${entryId}?permanent=true`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
    }
    await cleanupTestDatabase();
  });

  describe("Live Preview (/api/preview, /api/preview/authorize)", () => {
    it("rejects GET /api/preview without preview_token with 400", async () => {
      const res = await httpRequest("/api/preview", { redirect: "manual" });
      const body = await expectExactStatus(res, 400, "GET /api/preview missing token");
      expect(body.message).toBe("Missing preview_token");
    });

    it("rejects GET /api/preview with a forged token with 401", async () => {
      const res = await httpRequest("/api/preview?preview_token=forged.invalid.token&slug=/", {
        redirect: "manual",
      });
      const body = await expectExactStatus(res, 401, "GET /api/preview forged token");
      expect(body.message).toBe("Invalid or expired preview token");
    });

    it("denies unauthenticated POST /api/preview and POST /api/preview/authorize with 401", async () => {
      const previewPost = await httpRequest("/api/preview", {
        method: "POST",
        body: { collectionId: COLLECTION, entryId, language: "en" },
      });
      await expectErrorEnvelope(
        previewPost,
        {
          status: 401,
          code: "UNAUTHORIZED",
          message: "Authentication required for preview authorization",
        },
        "unauth POST /api/preview",
      );

      const authorizePost = await httpRequest("/api/preview/authorize", {
        method: "POST",
        body: { collectionId: COLLECTION, entryId, language: "en" },
      });
      await expectErrorEnvelope(authorizePost, AUTH_REQUIRED, "unauth POST /api/preview/authorize");
    });

    it("authorizes a preview URL for admin and returns a signed preview_token", async () => {
      const res = await httpRequest("/api/preview/authorize", {
        method: "POST",
        cookie: adminCookie,
        body: { collectionId: COLLECTION, entryId, language: "en" },
      });
      const body = await expectExactStatus(res, 200, "admin POST /api/preview/authorize");
      const previewUrl = expectStringField(body, "previewUrl", "preview authorize response");
      const parsed = new URL(previewUrl);
      const token = parsed.searchParams.get("preview_token");
      expect(typeof token, "previewUrl must include preview_token").toBe("string");
      expect((token ?? "").length).toBeGreaterThan(20);
      validPreviewToken = token ?? "";
    });

    it("blocks open-redirect slugs on GET /api/preview with 400 Invalid preview target", async () => {
      expect(validPreviewToken.length, "precondition: valid preview token").toBeGreaterThan(0);

      for (const evilSlug of ["//evil.com", "https://evil.com", "/\\evil.com"]) {
        const res = await httpRequest(
          `/api/preview?preview_token=${encodeURIComponent(validPreviewToken)}&slug=${encodeURIComponent(evilSlug)}`,
          { redirect: "manual" },
        );
        const body = await expectExactStatus(
          res,
          400,
          `GET /api/preview open-redirect slug=${evilSlug}`,
        );
        expect(body.message).toBe("Invalid preview target");
      }
    });

    it("redirects with 307 and sets HttpOnly cms_preview_token for a valid token and relative slug", async () => {
      expect(validPreviewToken.length, "precondition: valid preview token").toBeGreaterThan(0);

      const res = await httpRequest(
        `/api/preview?preview_token=${encodeURIComponent(validPreviewToken)}&slug=/`,
        { redirect: "manual" },
      );
      expect(res.status, "valid GET /api/preview handshake status").toBe(307);

      const location = res.headers.get("location") ?? "";
      expect(location.startsWith("/?preview_token="), `unexpected Location: ${location}`).toBe(
        true,
      );

      const previewTokenCookie = readSetCookies(res).find((cookie) =>
        cookie.startsWith("cms_preview_token="),
      );
      expect(previewTokenCookie, "cms_preview_token cookie must be set").toBeDefined();
      expect((previewTokenCookie ?? "").toLowerCase()).toContain("httponly");
    });
  });

  describe("Collaboration Yjs (/api/collaboration/yjs)", () => {
    it("denies unauthenticated GET and POST /api/collaboration/yjs with 401 UNAUTHORIZED", async () => {
      const getRes = await httpRequest(
        `/api/collaboration/yjs?docId=${encodeURIComponent(validDocId)}`,
      );
      await expectErrorEnvelope(getRes, AUTH_REQUIRED, "unauth GET /api/collaboration/yjs");

      const postRes = await httpRequest("/api/collaboration/yjs", {
        method: "POST",
        body: { docId: validDocId, updateBase64: "AAA=" },
      });
      await expectErrorEnvelope(postRes, AUTH_REQUIRED, "unauth POST /api/collaboration/yjs");
    });

    it("rejects missing and injected docId values on GET with 400 BAD_REQUEST", async () => {
      const missing = await httpRequest("/api/collaboration/yjs", {
        cookie: adminCookie,
      });
      await expectErrorEnvelope(
        missing,
        { status: 400, code: "BAD_REQUEST", message: "docId is required" },
        "admin GET /api/collaboration/yjs missing docId",
      );

      for (const badDocId of ["system:secret", "../../admin"]) {
        const res = await httpRequest(
          `/api/collaboration/yjs?docId=${encodeURIComponent(badDocId)}`,
          { cookie: adminCookie },
        );
        await expectErrorEnvelope(
          res,
          {
            status: 400,
            code: "BAD_REQUEST",
            message: "Invalid collaboration docId",
          },
          `admin GET /api/collaboration/yjs docId=${badDocId}`,
        );
      }
    });

    it("denies read-only guest POST /api/collaboration/yjs with 403 FORBIDDEN", async () => {
      const res = await httpRequest("/api/collaboration/yjs", {
        method: "POST",
        cookie: guestCookie,
        body: { docId: validDocId, updateBase64: "AAA=" },
      });
      await expectErrorEnvelope(res, FORBIDDEN, "guest POST /api/collaboration/yjs");
    });

    it("rejects oversized updateBase64 (>2 MiB) with 413 PAYLOAD_TOO_LARGE", async () => {
      const oversized = "A".repeat(MAX_YJS_UPDATE_BASE64_LENGTH + 16);
      const res = await httpRequest("/api/collaboration/yjs", {
        method: "POST",
        cookie: adminCookie,
        body: { docId: validDocId, updateBase64: oversized },
      });
      await expectErrorEnvelope(
        res,
        {
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: "Yjs update payload too large",
        },
        "admin POST /api/collaboration/yjs oversized payload",
      );
    });

    it("allows admin GET and POST on a valid entry docId", async () => {
      const getRes = await httpRequest(
        `/api/collaboration/yjs?docId=${encodeURIComponent(validDocId)}`,
        { cookie: adminCookie },
      );
      const getBody = await expectExactStatus(getRes, 200, "admin GET /api/collaboration/yjs");
      expect(getBody.success).toBe(true);
      const stateBase64 = expectStringField(getBody, "stateBase64", "Yjs GET response");
      expect(stateBase64.length).toBeGreaterThan(0);

      const postRes = await httpRequest("/api/collaboration/yjs", {
        method: "POST",
        cookie: adminCookie,
        body: { docId: validDocId, updateBase64: stateBase64 },
      });
      const postBody = await expectExactStatus(postRes, 200, "admin POST /api/collaboration/yjs");
      expect(postBody.success).toBe(true);
    });
  });
});
