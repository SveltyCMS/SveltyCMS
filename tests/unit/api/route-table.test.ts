/**
 * @file tests/unit/api/route-table.test.ts
 * @description Unit tests for the declarative API route table: method-aware
 * permission resolvers, alias inheritance, the three derived maps
 * (`NAMESPACE_CONFIG`, fail-closed `ENDPOINT_PERMISSIONS`, tenant namespaces),
 * endpoint-permission parity, and the integration HTTP coverage manifest.
 *
 * Features:
 * - Method-aware route permission resolvers, aliases, and tenant namespaces
 * - `ENDPOINT_PERMISSIONS` parity with every routable `_API_NAMESPACE_KEYS` entry
 * - HTTP coverage manifest completeness against `API_ROUTE_TABLE`
 */

import { describe, expect, it } from "vitest";
import {
  API_ROUTE_TABLE,
  buildCacheableNamespaces,
  buildCacheablePrefixes,
  buildEndpointPermissions,
  buildNamespaceConfig,
  buildTenantRequiredNamespaces,
  type ApiRouteEntry,
  type EndpointPermission,
} from "@src/routes/api/[...path]/route-table";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";
import { _API_NAMESPACE_KEYS } from "@src/routes/api/[...path]/+server";
import { API_NAMESPACE_COVERAGE } from "../../integration/api/api-namespace-coverage.manifest";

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

describe("buildCacheableNamespaces and buildCacheablePrefixes", () => {
  it("derives dispatcher-cacheable namespaces and their aliases", () => {
    const namespaces = buildCacheableNamespaces();

    expect(namespaces.has("collections")).toBe(true);
    expect(namespaces.has("content")).toBe(true);
    expect(namespaces.has("content-structure")).toBe(true);
    expect(namespaces.has("settings")).toBe(true);
    expect(namespaces.has("system-settings")).toBe(true);
    expect(namespaces.has("system")).toBe(true);
    expect(namespaces.has("config")).toBe(true);
    expect(namespaces.has("config-sync")).toBe(true);
    expect(namespaces.has("config_sync")).toBe(true);
    // Classifier-only cacheable namespaces stay out of the narrower dispatcher set
    expect(namespaces.has("workflows")).toBe(false);
    expect(namespaces.has("media")).toBe(false);
    expect(namespaces.has("graphql")).toBe(false);
    expect(namespaces.has("auth")).toBe(false);
  });

  it("derives /api/<namespace> prefixes for all cacheable routes and aliases", () => {
    const prefixes = buildCacheablePrefixes();

    expect(prefixes).toContain("/api/collections");
    expect(prefixes).toContain("/api/content");
    expect(prefixes).toContain("/api/content-structure");
    expect(prefixes).toContain("/api/graphql");
    expect(prefixes).toContain("/api/media");
    expect(prefixes).toContain("/api/website-tokens");
    expect(prefixes).toContain("/api/workflows");
    expect(prefixes).not.toContain("/api/auth");
    expect(prefixes).not.toContain("/api/setup");
  });

  it("handles custom tables for both cacheability builders", () => {
    const table: Record<string, ApiRouteEntry> = {
      hot: { tenantScoped: false, cacheable: true, dispatcherCacheable: true, aliases: ["hot-a"] },
      laneOnly: { tenantScoped: false, cacheable: true, aliases: ["lane-a"] },
      uncached: { tenantScoped: false },
    };

    expect([...buildCacheableNamespaces(table)].sort()).toEqual(["hot", "hot-a"]);
    expect([...buildCacheablePrefixes(table)].sort()).toEqual([
      "/api/hot",
      "/api/hot-a",
      "/api/lane-a",
      "/api/laneOnly",
    ]);
  });
});

describe("endpoint-permissions-parity", () => {
  const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, "");

  /** Intentionally unmapped in ENDPOINT_PERMISSIONS (fail-closed / public / setup / test-bypass). */
  const INTENTIONALLY_UNMAPPED = new Set([
    "auth",
    "user",
    "scim",
    "setup",
    "health",
    "gettokensprovided",
    "reset",
    "seed",
    "reinitialize",
  ]);

  describe("ENDPOINT_PERMISSIONS parity with _API_NAMESPACE_KEYS", () => {
    it("maps every non-exempt routable namespace in NAMESPACE_CONFIG", () => {
      const mapped = new Set(Object.keys(ENDPOINT_PERMISSIONS).map(norm));
      const missing = _API_NAMESPACE_KEYS.filter((k) => {
        const n = norm(k);
        return !mapped.has(n) && !INTENTIONALLY_UNMAPPED.has(n);
      });
      expect(missing).toEqual([]);
    });
  });
});

describe("api-namespace-coverage-contract", () => {
  function expectedKeys(): string[] {
    const keys: string[] = [];
    for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
      keys.push(namespace);
      for (const alias of entry.aliases ?? []) keys.push(alias);
    }
    return keys.sort();
  }

  describe("API namespace HTTP coverage manifest contract", () => {
    const routeKeys = expectedKeys();
    const manifestKeys = Object.keys(API_NAMESPACE_COVERAGE).sort();

    it("covers every canonical API_ROUTE_TABLE key and alias", () => {
      const missing = routeKeys.filter((key) => !(key in API_NAMESPACE_COVERAGE));
      expect(
        missing,
        `Add a coverage entry in api-namespace-coverage.manifest.ts for: ${missing.join(", ")}`,
      ).toEqual([]);
    });

    it("has no stale manifest entries outside API_ROUTE_TABLE", () => {
      const known = new Set(routeKeys);
      const stale = manifestKeys.filter((key) => !known.has(key));
      expect(stale, `Remove stale manifest entries: ${stale.join(", ")}`).toEqual([]);
    });

    it("pins the exact dispatcher binding for every covered key", () => {
      const bindings = buildNamespaceConfig(API_ROUTE_TABLE);
      const mismatches: string[] = [];
      for (const key of routeKeys) {
        const expected = bindings[key] ?? null;
        const actual = API_NAMESPACE_COVERAGE[key]?.dispatch ?? null;
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          mismatches.push(
            `${key}: expected ${JSON.stringify(expected)} but manifest has ${JSON.stringify(actual)}`,
          );
        }
      }
      expect(mismatches).toEqual([]);
    });

    it("gives every key at least one unauth probe plus an exact-status probe", () => {
      const problems: string[] = [];
      for (const key of routeKeys) {
        const entry = API_NAMESPACE_COVERAGE[key];
        if (!entry || entry.probes.length === 0) {
          problems.push(`${key}: no probes`);
          continue;
        }
        if (!entry.probes.some((probe) => probe.auth === "none")) {
          problems.push(`${key}: no unauthenticated probe`);
        }
        for (const probe of entry.probes) {
          if (!Number.isInteger(probe.expect.status)) {
            problems.push(`${key}: probe "${probe.name}" has non-integer status`);
          }
          const prefix = `/api/${key}`;
          const inNamespace =
            probe.path === prefix ||
            probe.path.startsWith(`${prefix}/`) ||
            probe.path.startsWith(`${prefix}?`);
          if (!inNamespace) {
            problems.push(`${key}: probe path "${probe.path}" is outside ${prefix}`);
          }
        }
      }
      expect(problems).toEqual([]);
    });

    it("uses unique probe names inside each namespace entry", () => {
      const duplicates: string[] = [];
      for (const [key, entry] of Object.entries(API_NAMESPACE_COVERAGE)) {
        const names = entry.probes.map((probe) => probe.name);
        if (new Set(names).size !== names.length) duplicates.push(key);
      }
      expect(duplicates).toEqual([]);
    });
  });
});
