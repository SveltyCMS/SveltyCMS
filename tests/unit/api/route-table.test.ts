/**
 * @file tests/unit/api/route-table.test.ts
 * @description Unit tests for the declarative API route table: method-aware
 * permission resolvers, alias inheritance, and the three derived maps
 * (`NAMESPACE_CONFIG`, fail-closed `ENDPOINT_PERMISSIONS`, tenant namespaces).
 */

import { describe, expect, it } from "vitest";
import {
  API_ROUTE_TABLE,
  buildEndpointPermissions,
  buildNamespaceConfig,
  buildTenantRequiredNamespaces,
  type ApiRouteEntry,
  type EndpointPermission,
} from "@src/routes/api/[...path]/route-table";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";

function resolvePermission(entry: ApiRouteEntry, method: string): string {
  const permission: EndpointPermission | undefined = entry.permission;
  if (permission === undefined) throw new Error("entry has no permission");
  return typeof permission === "function" ? permission(method) : permission;
}

describe("API_ROUTE_TABLE permission resolvers", () => {
  it("keeps method-aware read vs write capabilities", () => {
    const cases: Array<[string, Record<string, string>]> = [
      [
        "system",
        {
          GET: "system:read",
          HEAD: "system:read",
          POST: "system:settings",
          DELETE: "system:settings",
        },
      ],
      [
        "collections",
        { GET: "collections:read", HEAD: "collections:read", POST: "collections:write" },
      ],
      ["content", { GET: "collection:read", HEAD: "collection:read", PUT: "collection:write" }],
      ["virtual-collections", { GET: "collection:read", PATCH: "collection:write" }],
      ["config", { GET: "config:read", HEAD: "config:read", POST: "config:write" }],
      ["workflows", { GET: "collections:read", POST: "workflow:transition" }],
      ["content-export", { GET: "content:read", POST: "content:export" }],
      ["content-import", { GET: "content:read", POST: "content:import" }],
      ["importers", { GET: "content:read", POST: "content:import" }],
      ["content-sync", { GET: "content:read", POST: "content:sync" }],
      ["migrations", { GET: "migration:read", POST: "migration:apply" }],
      ["backups", { GET: "backup:read", POST: "backup:create" }],
      ["gdpr", { GET: "user:read", DELETE: "user:write" }],
    ];

    for (const [namespace, expected] of cases) {
      const entry = API_ROUTE_TABLE[namespace];
      expect(entry, namespace).toBeDefined();
      for (const [method, permission] of Object.entries(expected)) {
        expect(resolvePermission(entry!, method), `${namespace} ${method}`).toBe(permission);
      }
    }
  });

  it("resolves media read/delete/write capabilities per method", () => {
    const media = API_ROUTE_TABLE.media!;
    expect(resolvePermission(media, "GET")).toBe("media:read");
    expect(resolvePermission(media, "OPTIONS")).toBe("media:read");
    expect(resolvePermission(media, "DELETE")).toBe("media:delete");
    expect(resolvePermission(media, "POST")).toBe("media:write");
    expect(resolvePermission(media, "PATCH")).toBe("media:write");

    const virtualFolder = API_ROUTE_TABLE["system-virtual-folder"]!;
    expect(resolvePermission(virtualFolder, "GET")).toBe("media:read");
    expect(resolvePermission(virtualFolder, "HEAD")).toBe("media:read");
    expect(resolvePermission(virtualFolder, "DELETE")).toBe("media:delete");
    expect(resolvePermission(virtualFolder, "POST")).toBe("media:write");
  });

  it("keeps static capability strings for single-capability namespaces", () => {
    expect(API_ROUTE_TABLE.search!.permission).toBe("collection:read");
    expect(API_ROUTE_TABLE.events!.permission).toBe("collection:read");
    expect(API_ROUTE_TABLE.dashboard!.permission).toBe("dashboard:read");
    expect(API_ROUTE_TABLE.ai!.permission).toBe("ai:use");
    expect(API_ROUTE_TABLE.security!.permission).toBe("system:admin");
    expect(API_ROUTE_TABLE.webhooks!.permission).toBe("config:webhooks");
    expect(API_ROUTE_TABLE.seo!.permission).toBe("collections:read");
  });

  it("marks every route entry with a tenantScoped boolean", () => {
    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      expect(typeof entry.tenantScoped, namespace).toBe("boolean");
    }
  });
});

describe("buildNamespaceConfig", () => {
  it("derives handler bindings and inherits aliases", () => {
    const config = buildNamespaceConfig();

    expect(config.token).toEqual({ handler: "tokens", fn: "handleTokenRoutes" });
    expect(config["website-tokens"]).toEqual(config.token);
    expect(config["content-structure"]).toEqual(config.content);
    expect(config["system-settings"]).toEqual(config.settings);
    expect(config["config_sync"]).toEqual(config.config);
    expect(config["config-sync"]).toEqual(config.config);
  });

  it("omits entries without handler or fn and keeps sub-route namespaces out of the table", () => {
    const config = buildNamespaceConfig();

    // Drafts is a sub-route (`/api/collections/:id/drafts…`), not a namespace.
    expect(API_ROUTE_TABLE.drafts).toBeUndefined();
    expect(config.drafts).toBeUndefined();
    expect(config.auth).toEqual({ handler: "auth", fn: "handleAuthUserRoutes" });
  });

  it("skips incomplete custom entries and aliases complete ones", () => {
    const table: Record<string, ApiRouteEntry> = {
      ok: { handler: "h", fn: "f", tenantScoped: false },
      noHandler: { fn: "f", tenantScoped: false },
      noFn: { handler: "h", tenantScoped: false },
      aliased: { handler: "h2", fn: "f2", tenantScoped: false, aliases: ["alias-a", "alias-b"] },
    };

    expect(buildNamespaceConfig(table)).toEqual({
      ok: { handler: "h", fn: "f" },
      aliased: { handler: "h2", fn: "f2" },
      "alias-a": { handler: "h2", fn: "f2" },
      "alias-b": { handler: "h2", fn: "f2" },
    });
  });
});

describe("buildEndpointPermissions", () => {
  it("returns a null-prototype fail-closed map", () => {
    const map = buildEndpointPermissions();

    expect(Object.getPrototypeOf(map)).toBeNull();
    expect(map.toString).toBeUndefined();
    expect(map.constructor).toBeUndefined();
    expect(map.hasOwnProperty).toBeUndefined();
    expect(map["not-a-namespace"]).toBeUndefined();
  });

  it("includes aliases and skips public and removed namespaces", () => {
    const map = buildEndpointPermissions();

    expect(API_ROUTE_TABLE.drafts).toBeUndefined();
    expect(map.drafts).toBeUndefined();
    expect(map["website-tokens"]).toBe(API_ROUTE_TABLE.token!.permission);
    expect(map["config_sync"]).toBe(API_ROUTE_TABLE.config!.permission);
    expect(map["config-sync"]).toBe(API_ROUTE_TABLE.config!.permission);
    expect(map["content-structure"]).toBe(API_ROUTE_TABLE.content!.permission);

    for (const publicNamespace of [
      "auth",
      "user",
      "get-tokens-provided",
      "scim",
      "setup",
      "health",
      "reset",
      "seed",
      "reinitialize",
    ]) {
      expect(publicNamespace in map, publicNamespace).toBe(false);
    }
  });

  it("matches the exported ENDPOINT_PERMISSIONS map", () => {
    const map = buildEndpointPermissions();

    expect(Object.keys(map).sort()).toEqual(Object.keys(ENDPOINT_PERMISSIONS).sort());
    for (const key of Object.keys(map)) {
      expect(ENDPOINT_PERMISSIONS[key], key).toBe(map[key]);
    }
    expect(Object.getPrototypeOf(ENDPOINT_PERMISSIONS)).toBeNull();
  });

  it("skips entries without a permission and propagates aliases on custom tables", () => {
    const map = buildEndpointPermissions({
      withAlias: { permission: "x:read", tenantScoped: false, aliases: ["withAlias-alias"] },
      resolver: {
        permission: (method) => (method === "GET" ? "r:read" : "r:write"),
        tenantScoped: false,
      },
      permissionless: { handler: "h", fn: "f", tenantScoped: false },
    });

    expect(Object.getPrototypeOf(map)).toBeNull();
    expect(map.withAlias).toBe("x:read");
    expect(map["withAlias-alias"]).toBe("x:read");
    expect(typeof map.resolver).toBe("function");
    expect("permissionless" in map).toBe(false);
  });
});

describe("buildTenantRequiredNamespaces", () => {
  it("derives tenant-scoped namespaces and their aliases", () => {
    const tenants = buildTenantRequiredNamespaces();

    expect(tenants.has("collections")).toBe(true);
    expect(tenants.has("content")).toBe(true);
    expect(tenants.has("content-structure")).toBe(true);
    expect(tenants.has("auth")).toBe(false);
    expect(tenants.has("token")).toBe(false);
    expect(tenants.has("website-tokens")).toBe(false);

    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      expect(tenants.has(namespace), namespace).toBe(entry.tenantScoped);
      for (const alias of entry.aliases ?? []) {
        expect(tenants.has(alias), alias).toBe(entry.tenantScoped);
      }
    }
  });

  it("handles custom tables and aliases", () => {
    const tenants = buildTenantRequiredNamespaces({
      scoped: { tenantScoped: true, aliases: ["scoped-alias"] },
      global: { tenantScoped: false, aliases: ["global-alias"] },
    });

    expect([...tenants].sort()).toEqual(["scoped", "scoped-alias"]);
  });
});
