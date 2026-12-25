/**
 * @file tests/unit/hooks/route-access-audit.test.ts
 * @description Route access audit — verifies protected CMS paths, production
 * backdoor closure, and per-request tenant resolution for turbo fast paths.
 *
 * Features:
 * - Protected CMS routes are never public; intentional public/bootstrap routes stay accessible
 * - Production test-bypass closure requires TEST_MODE + valid secret
 * - Per-request tenant header override only in test mode; invalid values fall back
 */

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { isPublicRoute, isBootstrapRoute } from "@utils/hook-utils";
import {
  applyTestBypassFromRequest,
  isTestOrBenchmarkEnvironment,
} from "@utils/test-bypass.server";
import { resolveRequestTenant } from "@src/hooks/request-tenant";
import type { DatabaseId } from "@src/content/types";

/** CMS routes that MUST require authentication (hooks + page guards). */
const PROTECTED_CMS_ROUTES = [
  "/dashboard",
  "/config",
  "/config/queue",
  "/config/monitor",
  "/config/collectionbuilder",
  "/mediagallery",
  "/user",
  "/en/posts",
  "/admin",
  "/config/tenants",
  "/api/collections/posts",
  "/api/media",
  "/api/graphql",
  "/api/commerce/orders",
  "/api/chat",
  "/api/permission/update",
  "/email-previews",
];

/** Routes intentionally public (unregistered users allowed). */
const INTENTIONAL_PUBLIC_ROUTES = [
  "/login",
  "/register",
  "/setup",
  "/api/auth/login",
  "/api/system/health",
  "/api/settings/public",
  "/share/abc123",
  "/api/media/share",
  "/api/preview",
  "/api/commerce/cart",
  "/api/commerce/checkout",
  "/api/stripe/webhook",
];

describe("Route Access Audit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("protected CMS routes are not public in production mode", () => {
    for (const path of PROTECTED_CMS_ROUTES) {
      expect(isPublicRoute(path, false)).toBe(false);
    }
  });

  it("intentional public routes remain accessible without session", () => {
    for (const path of INTENTIONAL_PUBLIC_ROUTES) {
      const accessibleWithoutSession = isPublicRoute(path, false) || isBootstrapRoute(path);
      expect(accessibleWithoutSession).toBe(true);
    }
  });

  it("bootstrap routes exclude admin surfaces", () => {
    expect(isBootstrapRoute("/dashboard")).toBe(false);
    expect(isBootstrapRoute("/config/queue")).toBe(false);
    expect(isBootstrapRoute("/api/collections")).toBe(false);
    expect(isBootstrapRoute("/login")).toBe(true);
    expect(isBootstrapRoute("/api/system/health")).toBe(true);
  });

  describe("Production backdoor closure", () => {
    beforeEach(() => {
      vi.stubEnv("TEST_MODE", undefined);
      vi.stubEnv("VITE_TEST_MODE", undefined);
      vi.stubEnv("PLAYWRIGHT_TEST", undefined);
      vi.stubEnv("BENCHMARK", undefined);
      vi.stubEnv("TEST_API_SECRET", undefined);
    });

    it("isTestOrBenchmarkEnvironment is false without env flags", () => {
      expect(isTestOrBenchmarkEnvironment()).toBe(false);
    });

    it("rejects known hardcoded test secret in production", () => {
      const locals = {} as App.Locals;
      const request = new Request("http://localhost/api/collections", {
        headers: { "x-test-secret": "SVELTYCMS_TEST_SECRET_2026" },
      });
      expect(applyTestBypassFromRequest(request, locals)).toBe(false);
      expect(locals.user).toBeUndefined();
    });

    it("rejects arbitrary test secret in production", () => {
      const locals = {} as App.Locals;
      const request = new Request("http://localhost/dashboard", {
        headers: { "x-test-secret": "any-secret" },
      });
      expect(applyTestBypassFromRequest(request, locals)).toBe(false);
    });

    it("allows bypass only when TEST_MODE and valid secret are both set", () => {
      vi.stubEnv("TEST_MODE", "true");
      vi.stubEnv("TEST_API_SECRET", "audit-secret-2026");

      const locals = {} as App.Locals;
      const request = new Request("http://localhost/api/collections", {
        headers: { "x-test-secret": "audit-secret-2026" },
      });
      expect(applyTestBypassFromRequest(request, locals)).toBe(true);
      expect(locals.user?.isAdmin).toBe(true);
    });
  });
});

describe("request-tenant", () => {
  const SESSION_TENANT = "session-tenant" as DatabaseId;

  function req(headers: Record<string, string> = {}): Request {
    return new Request("http://localhost/api/collections/posts", { headers });
  }

  describe("resolveRequestTenant", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("prefers the test-mode header over the session tenant", () => {
      vi.stubEnv("TEST_MODE", "true");
      expect(resolveRequestTenant(req({ "x-test-tenant-id": "tenant-b" }), SESSION_TENANT)).toBe(
        "tenant-b",
      );
    });

    it("accepts x-tenant-id as an alias in test mode", () => {
      vi.stubEnv("TEST_MODE", "true");
      expect(resolveRequestTenant(req({ "x-tenant-id": "tenant-c" }), SESSION_TENANT)).toBe(
        "tenant-c",
      );
    });

    it("ignores the header outside test mode", () => {
      vi.stubEnv("TEST_MODE", "");
      vi.stubEnv("PLAYWRIGHT_TEST", "");
      vi.stubEnv("NODE_ENV", "production");
      expect(resolveRequestTenant(req({ "x-test-tenant-id": "tenant-b" }), SESSION_TENANT)).toBe(
        SESSION_TENANT,
      );
    });

    it("rejects the literal null and non-slug values", () => {
      vi.stubEnv("TEST_MODE", "true");
      for (const value of ["null", "a/b", " ", "a b", "tenant;drop"]) {
        expect(resolveRequestTenant(req({ "x-test-tenant-id": value }), SESSION_TENANT)).toBe(
          SESSION_TENANT,
        );
      }
    });

    it("falls back to null when neither source has a tenant", () => {
      vi.stubEnv("TEST_MODE", "true");
      expect(resolveRequestTenant(req(), null)).toBeNull();
    });
  });
});
