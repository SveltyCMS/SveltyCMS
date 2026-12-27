/**
 * @file tests/unit/auth/sso/sso-provider-registry.test.ts
 * @description SAML SSO provider discovery and SSO provider management route handler.
 *
 * Features:
 * - saml-sso-federation: merged suite preserved verbatim under its stem describe
 * - sso-providers-handler: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { isSamlConfigured } from "@src/databases/auth/saml-auth";
import {
  getPublicSsoProviders,
  clearSsoProviders,
  registerSsoProvider,
  getAllSsoProviders,
} from "@src/databases/auth/sso-session";
import type { SsoProviderConfig } from "@src/databases/auth/sso-session";
import { handleSsoProvidersRoute } from "@src/routes/api/[...path]/handlers/auth-oidc";
import { isPublicRoute } from "@utils/hook-utils";
import type { DatabaseId } from "@src/content/types";

describe("saml-sso-federation", () => {
  describe("SAML 2.0 Enterprise SSO Federation", () => {
    const originalEntryPoint = process.env.SAML_ENTRY_POINT;

    beforeEach(() => {
      delete process.env.SAML_ENTRY_POINT;
    });

    afterEach(() => {
      if (originalEntryPoint) {
        process.env.SAML_ENTRY_POINT = originalEntryPoint;
      } else {
        delete process.env.SAML_ENTRY_POINT;
      }
    });

    it("detects when SAML is not configured", () => {
      expect(isSamlConfigured()).toBe(false);
      const providers = getPublicSsoProviders();
      expect(providers.some((p) => p.id === "saml")).toBe(false);
    });

    it("registers SAML provider when SAML_ENTRY_POINT is active", () => {
      process.env.SAML_ENTRY_POINT = "https://idp.okta.com/app/sveltycms/sso/saml";

      expect(isSamlConfigured()).toBe(true);

      const providers = getPublicSsoProviders("tenant-corp");
      const samlProvider = providers.find((p) => p.id === "saml");

      expect(samlProvider).toBeDefined();
      expect(samlProvider?.name).toBe("Enterprise SSO (SAML)");
      expect(samlProvider?.icon).toBe("mdi:shield-account-outline");
      expect(samlProvider?.authUrl).toContain("/api/auth/saml/login?tenant=tenant-corp");
    });
  });
});

describe("sso-providers-handler", () => {
  describe("handleSsoProvidersRoute", () => {
    const adminUser = {
      _id: "admin-1",
      email: "admin@example.com",
      role: "admin",
      isAdmin: true,
    };

    const editorUser = {
      _id: "editor-1",
      email: "editor@example.com",
      role: "editor",
      isAdmin: false,
    };

    const mockCms = {} as any;
    const tenantId = "test-tenant" as DatabaseId;

    beforeEach(() => {
      clearSsoProviders();
      registerSsoProvider(
        {
          id: "google",
          name: "Google Workspace",
          icon: "flat-color-icons:google",
          issuer: "https://accounts.google.com",
          clientId: "google-client-id-123",
          clientSecret: "top-secret-google-key",
          allowedRedirectUris: ["https://example.com/callback"],
          defaultRole: "editor",
        },
        tenantId,
      );
    });

    describe("GET /api/auth/sso-providers", () => {
      it("returns public metadata (stripped secrets and clientId) for non-admin callers", async () => {
        const event = {
          request: { method: "GET" },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        const response = await handleSsoProvidersRoute(event, mockCms, tenantId, editorUser);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(Array.isArray(body.data)).toBe(true);
        expect(body.data).toHaveLength(1);

        const provider = body.data[0];
        expect(provider.id).toBe("google");
        expect(provider.name).toBe("Google Workspace");
        expect(provider.icon).toBe("flat-color-icons:google");
        expect(provider.authUrl).toBe("/api/auth/oidc-login?provider=google");

        // Critical security check: clientSecret and clientId must NOT leak to non-admins
        expect(provider.clientSecret).toBeUndefined();
        expect(provider.clientId).toBeUndefined();
        expect(provider.issuer).toBeUndefined();
      });

      it("returns complete configuration with masked secrets for admin callers", async () => {
        const event = {
          request: { method: "GET" },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        const response = await handleSsoProvidersRoute(event, mockCms, tenantId, adminUser);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(body.data).toHaveLength(1);

        const provider = body.data[0];
        expect(provider.id).toBe("google");
        expect(provider.name).toBe("Google Workspace");
        expect(provider.clientId).toBe("google-client-id-123");
        expect(provider.issuer).toBe("https://accounts.google.com");
        expect(provider.defaultRole).toBe("editor");

        // Secret must be masked with bullet characters, never raw plaintext
        expect(provider.clientSecret).toBe("••••••••");
      });
    });

    describe("POST /api/auth/sso-providers", () => {
      it("rejects non-admin users with 403 Forbidden", async () => {
        const event = {
          request: {
            method: "POST",
            json: async () => [],
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        await expect(
          handleSsoProvidersRoute(event, mockCms, tenantId, editorUser),
        ).rejects.toMatchObject({
          status: 403,
        });
      });

      it("rejects requests where payload is not an array with 400 Bad Request", async () => {
        const event = {
          request: {
            method: "POST",
            json: async () => ({ id: "single-object" }),
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        await expect(
          handleSsoProvidersRoute(event, mockCms, tenantId, adminUser),
        ).rejects.toMatchObject({
          status: 400,
        });
      });

      it("rejects provider configuration missing id or issuer with 400 Bad Request", async () => {
        const event = {
          request: {
            method: "POST",
            json: async () => [{ id: "missing-issuer", issuer: "" }],
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        await expect(
          handleSsoProvidersRoute(event, mockCms, tenantId, adminUser),
        ).rejects.toMatchObject({
          status: 400,
        });
      });

      it("saves new providers with plaintext secret and returns masked response", async () => {
        const newPayload: SsoProviderConfig[] = [
          {
            id: "azure-ad",
            name: "Microsoft Entra ID",
            issuer: "https://login.microsoftonline.com/tenant-id/v2.0",
            clientId: "azure-client-id",
            clientSecret: "my-azure-secret",
            allowedRedirectUris: ["https://example.com/logout"],
            jitProvisioning: true,
            defaultRole: "viewer",
            roleMapping: {
              claimField: "groups",
              rules: [{ claimValue: "AdminGroup", role: "admin" }],
            },
          },
        ];

        const event = {
          request: {
            method: "POST",
            json: async () => newPayload,
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        const response = await handleSsoProvidersRoute(event, mockCms, tenantId, adminUser);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(body.data.count).toBe(1);

        // Verify internal state retains unmasked secret
        const internalProviders = getAllSsoProviders(tenantId);
        expect(internalProviders).toHaveLength(1);
        expect(internalProviders[0].clientSecret).toBe("my-azure-secret");
        expect(internalProviders[0].jitProvisioning).toBe(true);
        expect(internalProviders[0].roleMapping?.rules).toHaveLength(1);
      });

      it("preserves existing clientSecret when placeholder bullet string is submitted", async () => {
        const updatePayload = [
          {
            id: "google",
            name: "Google Workspace Updated",
            issuer: "https://accounts.google.com",
            clientId: "google-client-id-123",
            clientSecret: "••••••••", // Placeholder submitted from form
            allowedRedirectUris: ["https://example.com/callback"],
            defaultRole: "admin",
          },
        ];

        const event = {
          request: {
            method: "POST",
            json: async () => updatePayload,
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
        } as any;

        const response = await handleSsoProvidersRoute(event, mockCms, tenantId, adminUser);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(body.data.count).toBe(1);

        // Verify original secret "top-secret-google-key" was preserved, NOT overwritten with bullet characters
        const internal = getAllSsoProviders(tenantId);
        expect(internal[0].name).toBe("Google Workspace Updated");
        expect(internal[0].defaultRole).toBe("admin");
        expect(internal[0].clientSecret).toBe("top-secret-google-key");
      });

      it("enforces method-scoped public routing and role-based MFA on POST", async () => {
        expect(isPublicRoute("/api/auth/sso-providers", false, "GET")).toBe(true);
        expect(isPublicRoute("/api/auth/sso-providers", false, "POST")).toBe(false);

        const event = {
          request: {
            method: "POST",
            json: async () => [{ id: "okta", issuer: "https://idp.example.com" }],
          },
          url: new URL("http://localhost/api/auth/sso-providers"),
          locals: {
            roles: [{ _id: "admin", mfaRequired: true, permissions: [] }],
            sessionAmr: ["pwd"],
          },
        } as any;

        await expect(
          handleSsoProvidersRoute(event, mockCms, tenantId, adminUser),
        ).rejects.toMatchObject({
          status: 403,
          code: "MFA_REQUIRED",
        });
      });
    });
  });
});
