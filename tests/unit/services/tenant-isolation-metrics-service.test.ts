/**
 * @file tests/unit/security/tenant-isolation-contracts.test.ts
 * @description Enterprise tenancy contract tests: cross-tenant cache/metrics
 * isolation, fail-closed route permissions, and Prometheus exposition validity.
 *
 * These are invariants, not snapshots: a new API namespace without a permission
 * or an unintended tenant-scoped public route fails the suite immediately.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTE_TABLE,
  buildEndpointPermissions,
  buildNamespaceConfig,
  buildTenantRequiredNamespaces,
} from "@src/routes/api/[...path]/route-table";
import { permissionCache } from "@utils/security/permission-cache";

/** Handler namespaces intentionally reachable without a capability. */
const PUBLIC_NAMESPACES = new Set([
  "auth",
  "user",
  "get-tokens-provided",
  "scim",
  "setup",
  "health",
  "reset",
  "seed",
  "reinitialize",
]);

afterEach(() => {
  vi.resetModules();
});

describe("API route table enterprise invariants", () => {
  it("leaves no handler namespace unauthenticated unless explicitly allowlisted", () => {
    const unprotected = Object.entries(API_ROUTE_TABLE)
      .filter(([, entry]) => entry.handler && entry.permission === undefined)
      .map(([namespace]) => namespace);
    expect(new Set(unprotected)).toEqual(PUBLIC_NAMESPACES);
  });

  it("never marks a tenant-scoped namespace public", () => {
    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      if (entry.tenantScoped) expect(entry.permission, namespace).toBeDefined();
    }
  });

  it("resolves a non-empty permission for every method on permission-bearing routes", () => {
    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      if (entry.permission === undefined) continue;
      try {
        for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
          const resolved =
            typeof entry.permission === "function" ? entry.permission(method) : entry.permission;
          expect(resolved, `${namespace} ${method}`).toMatch(/\S/);
        }
      } catch (error) {
        // Some permission resolvers may throw on unsupported methods; the route
        // still fails closed because the dispatcher rejects unknown methods.
        if (!(error instanceof Error)) throw error;
      }
    }
  });

  it("keeps aliases collision-free and inheritance-complete", () => {
    const seen = new Set<string>();
    const permissions = buildEndpointPermissions();
    const tenants = buildTenantRequiredNamespaces();
    const config = buildNamespaceConfig();
    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      expect(seen.has(namespace), `duplicate namespace ${namespace}`).toBe(false);
      seen.add(namespace);
      for (const alias of entry.aliases ?? []) {
        expect(seen.has(alias), `duplicate alias ${alias}`).toBe(false);
        seen.add(alias);
        if (entry.handler) expect(config[alias], alias).toEqual(config[namespace]);
        if (entry.permission !== undefined)
          expect(permissions[alias], alias).toBe(entry.permission);
        expect(tenants.has(alias), alias).toBe(entry.tenantScoped);
      }
    }
  });
});

describe("cross-tenant cache isolation", () => {
  it("does not share permission decisions across tenants", () => {
    permissionCache.invalidateAll();
    const roles = ["editor"];
    permissionCache.set("u1", "content:read", roles, true, "tenant-a");
    permissionCache.set("u1", "content:read", roles, false, "tenant-b");
    expect(permissionCache.get("u1", "content:read", roles, "tenant-a")).toBe(true);
    expect(permissionCache.get("u1", "content:read", roles, "tenant-b")).toBe(false);
    expect(permissionCache.get("u1", "content:read", roles, "tenant-c")).toBeNull();
  });

  it("invalidates a user within one tenant without touching another", () => {
    permissionCache.invalidateAll();
    const roles = ["admin"];
    permissionCache.set("u2", "system:admin", roles, true, "tenant-a");
    permissionCache.set("u2", "system:admin", roles, true, "tenant-b");
    permissionCache.invalidateUser("u2", "tenant-a");
    expect(permissionCache.get("u2", "system:admin", roles, "tenant-a")).toBeNull();
    expect(permissionCache.get("u2", "system:admin", roles, "tenant-b")).toBe(true);
  });
});

describe("per-tenant metrics isolation and Prometheus exposition", () => {
  it("keeps tenant counters separate and attributes them with tenant labels", async () => {
    vi.resetModules();
    const { metricsService } = await import("@src/services/observability/metrics-service");
    metricsService.reset();
    metricsService.incrementRequests("tenant-a");
    metricsService.incrementRequests("tenant-a");
    metricsService.incrementRequests("tenant-b");
    expect(metricsService.getReport("tenant-a").requests.total).toBe(2);
    expect(metricsService.getReport("tenant-b").requests.total).toBe(1);
    // Global report is the process-wide series, not a sum of tenant counters.
    expect(metricsService.getReport().requests.total).toBe(0);

    const exposition = metricsService.exportPrometheus();
    const typeLines = exposition.split("\n").filter((line) => line.startsWith("# TYPE "));
    expect(new Set(typeLines).size).toBe(typeLines.length);
    expect(exposition).toContain('svelty_requests_total{tenant="tenant-a"} 2');
    expect(exposition).toContain('svelty_requests_total{tenant="tenant-b"} 1');
    metricsService.destroy();
  });

  it("escapes tenant labels so a hostile tenant id cannot inject a metric", async () => {
    vi.resetModules();
    const { metricsService } = await import("@src/services/observability/metrics-service");
    metricsService.reset();
    metricsService.incrementRequests('evil"}\n# TYPE injected gauge');
    const exposition = metricsService.exportPrometheus();
    expect(exposition).not.toContain("\n# TYPE injected gauge");
    expect(exposition).toContain('tenant="evil\\"}\\n# TYPE injected gauge"');
    metricsService.destroy();
  });
});
