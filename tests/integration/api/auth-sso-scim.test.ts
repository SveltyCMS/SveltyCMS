/**
 * @file tests/integration/api/auth-sso-scim.test.ts
 * @description Integration security tests for SAML 2.0, SCIM 2.0, and user
 * privilege-field stripping on `PUT /api/user/:id`.
 *
 * Features:
 * - SAML `/api/auth/saml/*` auth/RBAC, malformed config rejection, ACS method/forgery guards, and 404 handling
 * - SCIM `/api/scim/v2/*` auth/Bearer/RBAC guards, discovery endpoints, and non-admin user CRUD round-trip
 * - Self-service `PUT /api/user/:id` privilege-field stripping verification (editor stays non-admin)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  authJson,
  getApiBaseUrl,
  loginAs,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import { prepareAuthenticatedContext, testFixtures } from "../helpers/test-setup";
import {
  expectErrorEnvelope,
  expectErrorResult,
  expectExactStatus,
  isJsonRecord,
} from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

describe("Auth SSO (SAML), SCIM v2 & PUT /api/user/:id Security Integration", () => {
  let adminCookie: string;
  let editorCookie: string;
  let editorUserId = "";
  let createdScimUserId = "";

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();

    await testingAction("seed", {
      email: testFixtures.editorUser.email,
      password: testFixtures.editorUser.password,
      username: testFixtures.editorUser.username,
      role: "editor",
    });

    const editorLogin = await loginAs(
      testFixtures.editorUser.email,
      testFixtures.editorUser.password,
    );
    expect(editorLogin.status).toBe(200);
    expect(editorLogin.cookie.length).toBeGreaterThan(0);
    editorCookie = editorLogin.cookie;

    const me = await authGet("/api/user/me", editorCookie, { skipTestSecret: true });
    expect(me.status).toBe(200);
    const meData = isJsonRecord(me.body) && isJsonRecord(me.body.data) ? me.body.data : {};
    editorUserId = String(meData._id ?? meData.id ?? "");
    expect(editorUserId.length).toBeGreaterThan(0);
  }, 120_000);

  afterAll(async () => {
    if (createdScimUserId) {
      await authJson("POST", "/api/user/batch", adminCookie, {
        userIds: [createdScimUserId],
        action: "delete",
      });
    }
  });

  // ── SAML 2.0 ──────────────────────────────────────────────────────────────

  describe("SAML (/api/auth/saml/*)", () => {
    it("unauth GET /api/auth/saml/config → 401", async () => {
      const res = await authGet("/api/auth/saml/config", undefined, { skipTestSecret: true });
      expectErrorResult(
        res,
        {
          status: 401,
          code: "UNAUTHORIZED",
          message: "Authentication required",
        },
        "unauth GET /api/auth/saml/config",
      );
    });

    it("unauth POST /api/auth/saml/config → 401", async () => {
      const res = await authJson("POST", "/api/auth/saml/config", undefined, {
        entryPoint: "https://idp.example.com/sso",
      });
      expectErrorResult(res, AUTH_REQUIRED, "unauth POST /api/auth/saml/config");
    });

    it("editor GET /api/auth/saml/config → 403", async () => {
      const res = await authGet("/api/auth/saml/config", editorCookie, { skipTestSecret: true });
      expectErrorResult(
        res,
        {
          status: 403,
          code: "INTERNAL_ERROR",
          message: "Forbidden: Admin access required to manage SAML configuration",
        },
        "editor GET /api/auth/saml/config",
      );
    });

    it("editor POST /api/auth/saml/config → 403", async () => {
      const res = await authJson("POST", "/api/auth/saml/config", editorCookie, {
        entryPoint: "https://idp.example.com/sso",
      });
      expectErrorResult(
        res,
        {
          status: 403,
          code: "INTERNAL_ERROR",
          message: "Forbidden: Admin access required to manage SAML configuration",
        },
        "editor POST /api/auth/saml/config",
      );
    });

    it("admin GET /api/auth/saml/config → 200", async () => {
      const res = await authGet("/api/auth/saml/config", adminCookie, { skipTestSecret: true });
      expect(res.status).toBe(200);
      expect(isJsonRecord(res.body)).toBe(true);
      expect(res.body.success).toBe(true);
      expect(isJsonRecord(res.body.data)).toBe(true);
    });

    it("admin POST /api/auth/saml/config rejects array body → 400", async () => {
      const res = await authJson("POST", "/api/auth/saml/config", adminCookie, []);
      expectErrorResult(
        res,
        {
          status: 400,
          code: "INTERNAL_ERROR",
          message: "Invalid SAML config payload",
        },
        "admin POST /api/auth/saml/config with array body",
      );
    });

    it("admin POST /api/auth/saml/config rejects non-object body → 400", async () => {
      const res = await authJson("POST", "/api/auth/saml/config", adminCookie, "not-an-object");
      expectErrorResult(
        res,
        {
          status: 400,
          code: "INTERNAL_ERROR",
          message: "Invalid SAML config payload",
        },
        "admin POST /api/auth/saml/config with string body",
      );
    });

    it("GET /api/auth/saml/acs → 405", async () => {
      const res = await safeFetch(`${BASE_URL}/api/auth/saml/acs`, {
        method: "GET",
        skipTestSecret: true,
      });
      await expectErrorEnvelope(
        res,
        {
          status: 405,
          code: "INTERNAL_ERROR",
          message: "Method not allowed",
        },
        "GET /api/auth/saml/acs",
      );
    });

    it("POST /api/auth/saml/acs with missing payload → 400", async () => {
      const form = new FormData();
      const res = await safeFetch(`${BASE_URL}/api/auth/saml/acs`, {
        method: "POST",
        skipTestSecret: true,
        body: form,
      });
      const body = await expectExactStatus(res, 400, "POST /api/auth/saml/acs missing payload");
      expect(body.success).toBe(false);
      expect(body.message).toBe("Missing SAMLResponse");
    });

    it("POST /api/auth/saml/acs with forged payload → 403", async () => {
      const form = new FormData();
      form.append("SAMLResponse", Buffer.from("<samlp:Response/>").toString("base64"));
      form.append("RelayState", "forged-state");
      const res = await safeFetch(`${BASE_URL}/api/auth/saml/acs`, {
        method: "POST",
        skipTestSecret: true,
        body: form,
      });
      const body = await expectExactStatus(res, 403, "POST /api/auth/saml/acs forged payload");
      expect(body.success).toBe(false);
      expect(body.message).toBe("CSRF State mismatch");
    });

    it("GET /api/auth/saml/unknown → 404", async () => {
      const res = await authGet("/api/auth/saml/unknown", adminCookie, { skipTestSecret: true });
      expectErrorResult(
        res,
        {
          status: 404,
          code: "INTERNAL_ERROR",
          message: "SAML action 'unknown' not found",
        },
        "GET /api/auth/saml/unknown",
      );
    });
  });

  // ── SCIM v2 ───────────────────────────────────────────────────────────────

  describe("SCIM (/api/scim/v2/*)", () => {
    it("unauth GET /api/scim/v2/Users → 401", async () => {
      const res = await authGet("/api/scim/v2/Users", undefined, { skipTestSecret: true });
      expectErrorResult(res, AUTH_REQUIRED, "unauth GET /api/scim/v2/Users");
    });

    it("unauth POST /api/scim/v2/Users → 401", async () => {
      const res = await authJson("POST", "/api/scim/v2/Users", undefined, {
        userName: "unauth-scim@example.com",
      });
      expectErrorResult(res, AUTH_REQUIRED, "unauth POST /api/scim/v2/Users");
    });

    it("invalid Bearer token GET /api/scim/v2/Users → 401", async () => {
      const res = await safeFetch(`${BASE_URL}/api/scim/v2/Users`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer bad-token",
        },
        skipTestSecret: true,
      });
      const body = await expectExactStatus(res, 401, "invalid Bearer GET /api/scim/v2/Users");
      expect(body.code).toBe("UNAUTHORIZED");
    });

    it("editor session GET /api/scim/v2/Users → 403", async () => {
      const res = await authGet("/api/scim/v2/Users", editorCookie, { skipTestSecret: true });
      expectErrorResult(
        res,
        {
          status: 403,
          code: "FORBIDDEN",
          message: "Forbidden: Role editor denied for scim",
        },
        "editor GET /api/scim/v2/Users",
      );
    });

    it("admin GET /api/scim/v2/ServiceProviderConfig → 200", async () => {
      const res = await authGet("/api/scim/v2/ServiceProviderConfig", adminCookie, {
        skipTestSecret: true,
      });
      expect(res.status).toBe(200);
      expect(isJsonRecord(res.body)).toBe(true);
      expect(res.body.schemas).toContain(
        "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
      );
    });

    it("admin GET /api/scim/v2/Schemas → 200", async () => {
      const res = await authGet("/api/scim/v2/Schemas", adminCookie, { skipTestSecret: true });
      expect(res.status).toBe(200);
      expect(isJsonRecord(res.body)).toBe(true);
      expect(Array.isArray(res.body.Resources)).toBe(true);
      expect(res.body.totalResults).toBe(2);
    });

    it("admin POST → GET → PATCH → DELETE /api/scim/v2/Users provisions a non-admin user", async () => {
      const email = `scim_${Date.now()}@example.com`;

      const createRes = await authJson("POST", "/api/scim/v2/Users", adminCookie, {
        userName: email,
        displayName: "SCIM Test",
        name: { givenName: "SCIM", familyName: "Initial" },
        active: true,
      });
      expect(createRes.status).toBe(201);
      expect(isJsonRecord(createRes.body)).toBe(true);
      const id = String(createRes.body.id ?? "");
      expect(id.length).toBeGreaterThan(0);
      createdScimUserId = id;

      const createdRoles = Array.isArray(createRes.body.roles) ? createRes.body.roles : [];
      const primaryRole = isJsonRecord(createdRoles[0]) ? String(createdRoles[0].value ?? "") : "";
      expect(primaryRole).toBe("user");
      expect(primaryRole.toLowerCase()).not.toBe("admin");

      const getRes = await authGet(`/api/scim/v2/Users/${id}`, adminCookie, {
        skipTestSecret: true,
      });
      expect(getRes.status).toBe(200);
      expect(getRes.body.userName).toBe(email);
      expect(getRes.body.active).toBe(true);

      const patchRes = await authJson("PATCH", `/api/scim/v2/Users/${id}`, adminCookie, {
        Operations: [
          { op: "replace", path: "displayName", value: "SCIM Updated" },
          { op: "replace", path: "name.familyName", value: "UpdatedLast" },
        ],
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.displayName).toBe("SCIM Updated");
      expect(isJsonRecord(patchRes.body.name) ? patchRes.body.name.familyName : "").toBe(
        "UpdatedLast",
      );

      const deleteRes = await safeFetch(`${BASE_URL}/api/scim/v2/Users/${id}`, {
        method: "DELETE",
        headers: {
          Cookie: adminCookie,
          Origin: BASE_URL,
        },
        skipTestSecret: true,
      });
      expect(deleteRes.status).toBe(204);

      const afterDelete = await authGet(`/api/scim/v2/Users/${id}`, adminCookie, {
        skipTestSecret: true,
      });
      expect(afterDelete.status).toBe(200);
      expect(afterDelete.body.active).toBe(false);
    });
  });

  // ── Privilege-field stripping on PUT /api/user/:id ────────────────────────

  describe("Privilege-field stripping (PUT /api/user/:id)", () => {
    it("strips role/isAdmin/permissions on editor self PUT while updating username", async () => {
      const res = await authJson("PUT", `/api/user/${editorUserId}`, editorCookie, {
        role: "admin",
        isAdmin: true,
        permissions: ["system:admin"],
        username: "safe-put",
      });
      expect(res.status).toBe(200);

      const meRes = await authGet("/api/user/me", editorCookie, { skipTestSecret: true });
      expect(meRes.status).toBe(200);
      expect(isJsonRecord(meRes.body) && isJsonRecord(meRes.body.data)).toBe(true);
      const user = meRes.body.data;
      expect(user.username).toBe("safe-put");
      expect(user.isAdmin).not.toBe(true);
      expect(String(user.role ?? "").toLowerCase()).not.toBe("admin");
    });
  });
});
