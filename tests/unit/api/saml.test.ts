/**
 * @file tests/unit/api/saml.test.ts
 * @description Unit tests for SAML authentication endpoints.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@node-saml/node-saml", () => ({
  SAML: vi.fn(function (this: any) {
    this.getAuthorizeUrlAsync = vi
      .fn()
      .mockResolvedValue("https://idp.example.com/sso?SAMLRequest=...");
    this.validatePostResponseAsync = vi.fn().mockResolvedValue({
      profile: {
        nameID: "user@test.com",
        attributes: {
          "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress": "user@test.com",
        },
      },
    });
  }),
}));

import { beforeAll } from "vitest";
let dispatcherGET: any, dispatcherPOST: any;
beforeAll(async () => {
  const mod = await import("../../../src/routes/api/[...path]/+server");
  dispatcherGET = mod.GET;
  dispatcherPOST = mod.POST;
});
import { createMockRequestEvent } from "../utils/mock-event";
import { createMockSuperAdmin, createDbAdapterStub } from "../utils/mock-factories";

function encodeSAMLResponse(inResponseTo?: string): string {
  const attribute = inResponseTo ? ` InResponseTo="${inResponseTo}"` : "";
  return Buffer.from(
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"${attribute}></samlp:Response>`,
  ).toString("base64");
}

const ANON_ROLES = [{ _id: "admin", name: "Admin", isAdmin: true, permissions: [] }];

function samlDbStub() {
  const dbStub = createDbAdapterStub();
  dbStub.auth.getUserById = vi.fn();
  dbStub.collection.getModel = vi.fn().mockResolvedValue({});
  return dbStub;
}

describe("SAML API Unit Tests", () => {
  const createAcsEvent = (relayState: string, samlResponse: string) => {
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/auth/saml/acs",
      body: {},
      user: null,
      tenantId: undefined,
      dbAdapter: samlDbStub(),
      roles: ANON_ROLES,
    });
    const formData = new Map<string, string>();
    formData.set("SAMLResponse", samlResponse);
    formData.set("RelayState", relayState);

    (event as any).request = {
      method: "POST",
      headers: new Headers([["content-type", "application/x-www-form-urlencoded"]]),
      formData: vi.fn().mockResolvedValue(formData),
    };
    return event;
  };

  it("should return SAML config", async () => {
    const admin = createMockSuperAdmin({ _id: "admin1" });
    const event = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/auth/saml/config",
      body: {},
      user: admin,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: [],
    });
    (event as any).request = { method: "GET", headers: new Headers() };
    (event as any).cookies = { get: vi.fn(), set: vi.fn() };

    const response = await dispatcherGET(event as any);
    const result = await response!.json();
    expect(result.success).toBe(true);
  });

  it("should require an authenticated admin for SAML config", async () => {
    const anonymous = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/auth/saml/config",
      body: {},
      user: null,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: ANON_ROLES,
    });
    (anonymous as any).request = { method: "GET", headers: new Headers() };
    (anonymous as any).cookies = { get: vi.fn(), set: vi.fn() };

    const anonymousResponse = await dispatcherGET(anonymous as any);
    expect(anonymousResponse!.status).toBe(401);

    const editor = { _id: "editor1", email: "editor@test.com", role: "editor", isAdmin: false };
    const nonAdmin = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/auth/saml/config",
      body: {},
      user: editor,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: [],
    });
    (nonAdmin as any).request = { method: "GET", headers: new Headers() };
    (nonAdmin as any).cookies = { get: vi.fn(), set: vi.fn() };

    const nonAdminResponse = await dispatcherGET(nonAdmin as any);
    expect(nonAdminResponse!.status).toBe(403);
  });

  it("should persist a valid SAML connection for admins", async () => {
    const admin = createMockSuperAdmin({ _id: "admin1" });
    const payload = {
      entryPoint: "https://idp.example.com/sso",
      cert: "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----",
      issuer: "cms-entity",
    };
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/auth/saml/config",
      body: payload,
      user: admin,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: [],
    });
    (event as any).request = {
      method: "POST",
      headers: new Headers([["content-type", "application/json"]]),
      json: vi.fn().mockResolvedValue(payload),
    };
    (event as any).cookies = { get: vi.fn(), set: vi.fn() };

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(result.success).toBe(true);
    expect(result.data.id).toBe("conn_t1_sveltycms");
  });

  it("should reject an incomplete SAML connection payload", async () => {
    const admin = createMockSuperAdmin({ _id: "admin1" });
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/auth/saml/config",
      body: {},
      user: admin,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: [],
    });
    (event as any).request = {
      method: "POST",
      headers: new Headers([["content-type", "application/json"]]),
      json: vi.fn().mockResolvedValue({ entryPoint: "https://idp.example.com/sso" }),
    };
    (event as any).cookies = { get: vi.fn(), set: vi.fn() };

    const response = await dispatcherPOST(event as any);
    expect(response!.status).toBe(400);
  });

  it("should reject malformed raw metadata with 400", async () => {
    const admin = createMockSuperAdmin({ _id: "admin1" });
    const payload = { rawMetadata: "<md:EntityDescriptor" };
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/auth/saml/config",
      body: payload,
      user: admin,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: [],
    });
    (event as any).request = {
      method: "POST",
      headers: new Headers([["content-type", "application/json"]]),
      json: vi.fn().mockResolvedValue(payload),
    };
    (event as any).cookies = { get: vi.fn(), set: vi.fn() };

    const response = await dispatcherPOST(event as any);
    expect(response!.status).toBe(400);
  });

  it("should initialize SAML login", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/auth/saml/login",
      body: { email: "test@example.com" },
      user: null,
      tenantId: "t1",
      dbAdapter: samlDbStub(),
      roles: ANON_ROLES,
    });
    (event as any).request = {
      method: "POST",
      headers: new Headers(),
      json: vi.fn().mockResolvedValue({ email: "test@example.com" }),
    };
    (event as any).cookies = { get: vi.fn(), set: vi.fn() };

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(result.success).toBe(true);
    expect(result.data.url).toBeDefined();
    expect(event.cookies.set).toHaveBeenCalledWith(
      "saml_request_id",
      expect.any(String),
      expect.objectContaining({
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 300,
      }),
    );
  });

  it("should process SAML ACS callback successfully when state and request ID match", async () => {
    const event = createAcsEvent("valid-state-token", encodeSAMLResponse("request-123"));
    (event as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return "valid-state-token";
        if (name === "saml_request_id") return "request-123";
        return null;
      }),
      delete: vi.fn(),
    };

    // DB operations use the global mock adapter (already set up in setup.ts)
    const db = (globalThis as any).mockDbAdapter;
    db.auth.getUserByEmail.mockResolvedValue({
      success: true,
      data: { _id: "user123", email: "user@test.com" },
    });
    db.auth.createSession.mockResolvedValue({
      success: true,
      data: { _id: "session123" },
    });

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(result.success).toBe(true);
    expect(event.cookies.delete).toHaveBeenCalledWith("saml_state", {
      path: "/",
    });
    expect(event.cookies.delete).toHaveBeenCalledWith("saml_request_id", {
      path: "/",
    });
  });

  it("should block SAML ACS callback with 403 when state mismatched (CSRF Protection)", async () => {
    const event = createAcsEvent("attacker-state", encodeSAMLResponse("request-123"));
    (event as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return "victim-state";
        if (name === "saml_request_id") return "request-123";
        return null;
      }),
      delete: vi.fn(),
    };

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(response!.status).toBe(403);
    expect(result.success).toBe(false);
    expect(result.message).toContain("CSRF State mismatch");
  });

  it("should block SAML ACS callback with 403 when the request ID cookie is missing", async () => {
    const event = createAcsEvent("valid-state-token", encodeSAMLResponse("request-123"));
    (event as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return "valid-state-token";
        return null;
      }),
      delete: vi.fn(),
    };

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(response!.status).toBe(403);
    expect(result.success).toBe(false);
    expect(result.message).toContain("InResponseTo");
  });

  it("should block SAML ACS callback with 403 when InResponseTo does not match", async () => {
    const event = createAcsEvent("valid-state-token", encodeSAMLResponse("attacker-request"));
    (event as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return "valid-state-token";
        if (name === "saml_request_id") return "expected-request";
        return null;
      }),
      delete: vi.fn(),
    };

    const response = await dispatcherPOST(event as any);
    const result = await response!.json();
    expect(response!.status).toBe(403);
    expect(result.success).toBe(false);
    expect(result.message).toContain("InResponseTo");
  });

  it("strips sensitive credentials from the SAML ACS response and blocks blocked users", async () => {
    const validState = "valid-state-token";
    const requestId = "request-sec-1";
    const db = (globalThis as any).mockDbAdapter;

    // 1. Returned user must have password/totpSecret/backupCodes/resetToken/lockout stripped
    db.auth.getUserByEmail.mockResolvedValue({
      success: true,
      data: {
        _id: "user123",
        email: "user@test.com",
        password: "$argon2id$secret-hash",
        totpSecret: "JBSWY3DPEHPK3PXP",
        backupCodes: ["code-1"],
        resetToken: "reset-secret",
        googleRefreshToken: "refresh-secret",
        failedAttempts: 3,
        lockoutUntil: "2026-12-08T12:00:00.000Z",
      },
    });
    db.auth.createSession.mockResolvedValue({
      success: true,
      data: { _id: "session123" },
    });

    const okEvent = createAcsEvent(validState, encodeSAMLResponse(requestId));
    (okEvent as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return validState;
        if (name === "saml_request_id") return requestId;
        return null;
      }),
      delete: vi.fn(),
    };

    const okRes = await dispatcherPOST(okEvent as any);
    const okJson = await okRes!.json();
    expect(okRes!.status).toBe(200);
    expect(okJson.user.email).toBe("user@test.com");
    expect(okJson.user.password).toBeUndefined();
    expect(okJson.user.totpSecret).toBeUndefined();
    expect(okJson.user.backupCodes).toBeUndefined();
    expect(okJson.user.resetToken).toBeUndefined();
    expect(okJson.user.googleRefreshToken).toBeUndefined();
    expect(okJson.user.failedAttempts).toBeUndefined();
    expect(okJson.user.lockoutUntil).toBeUndefined();

    // 2. Blocked user must be denied 403 before createSession is called
    db.auth.createSession.mockClear();
    db.auth.getUserByEmail.mockResolvedValue({
      success: true,
      data: { _id: "user-blocked", email: "user@test.com", blocked: true },
    });
    const blockedReqId = "request-sec-2";
    const blockedEvent = createAcsEvent(validState, encodeSAMLResponse(blockedReqId));
    (blockedEvent as any).cookies = {
      get: vi.fn((name) => {
        if (name === "saml_state") return validState;
        if (name === "saml_request_id") return blockedReqId;
        return null;
      }),
      delete: vi.fn(),
    };
    const blockedRes = await dispatcherPOST(blockedEvent as any);
    expect(blockedRes!.status).toBe(403);
    expect(db.auth.createSession).not.toHaveBeenCalled();
  });
});
