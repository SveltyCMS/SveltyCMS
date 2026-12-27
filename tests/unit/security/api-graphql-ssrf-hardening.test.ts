/**
 * @file tests/unit/security/api-graphql-ssrf-hardening.test.ts
 * @description Regression tests for Wave D security hardening:
 * - Bun DNS-rebinding direct-IP transport, cache-miss fail-closed, IMDSv2 IPv6
 * - GraphQL inverse loader publication + matrix enforcement, allCollections & virtualCollections RBAC
 * - Webhook & automation secret/header redaction, preference denylist
 * - Cross-user AI chat memory IDOR isolation & `user-*` ownership checks
 * - Handler-level admin & cross-tenant guards (migrations, config, backups, system-mgmt, system-transfer)
 *
 * Features:
 * - Zero real DB / zero external network I/O
 * - Real core primitives (egress-guard, chat-memory, redactWebhook, handlers)
 */

import http from "node:http";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  createBunPinnedFetch,
  createNodePinnedFetch,
  isBlockedEgressHost,
  pinDnsResolution,
  validateEgressUrl,
} from "@utils/egress-guard";
import {
  REDACTED_PLACEHOLDER,
  mergeRedactedHeaders,
  redactWebhook,
  type Webhook,
} from "@src/services/background/webhook-service";
import {
  redactAutomationFlow,
  restoreRedactedAutomationSecrets,
} from "@src/routes/api/[...path]/handlers/system/system-workflows";
import { handlePreferenceRoutes } from "@src/routes/api/[...path]/handlers/system/system-telemetry";
import { assertConversationOwnership, chatMemory } from "@src/services/ai/chat-memory";
import { createLoaders } from "@src/routes/api/graphql/loaders";
import { virtualCollectionsResolvers } from "@src/routes/api/graphql/resolvers/virtual-collections";
import { handleMigrationRoutes } from "@src/routes/api/[...path]/handlers/migrations";
import { handleConfigRoutes } from "@src/routes/api/[...path]/handlers/config";
import { handleBackupRoutes } from "@src/routes/api/[...path]/handlers/backups";
import { handleSystemMgmtRoutes } from "@src/routes/api/[...path]/handlers/system/system-mgmt";
import {
  handleExportRoutes,
  handleImportRoutes,
  handleImporterRoutes,
} from "@src/routes/api/[...path]/handlers/system/system-transfer";
import type { DatabaseId } from "@src/content/types";
import type { RequestEvent } from "@sveltejs/kit";

function makeEvent(opts: {
  method?: string;
  url?: string;
  body?: unknown;
  user?: Record<string, unknown> | null;
  isAdmin?: boolean;
  roles?: unknown[];
}): RequestEvent {
  const method = opts.method ?? "POST";
  const urlStr = opts.url ?? "https://cms.local/api/test";
  const init: RequestInit = { method };
  if (opts.body !== undefined && method !== "GET") {
    init.body = JSON.stringify(opts.body);
    init.headers = { "content-type": "application/json" };
  }
  return {
    request: new Request(urlStr, init),
    url: new URL(urlStr),
    locals: {
      user: opts.user ?? null,
      isAdmin: opts.isAdmin ?? false,
      roles: opts.roles ?? [],
    },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

describe("1. Egress guard — IMDSv2 IPv6 & pinned DNS fail-closed", () => {
  it("blocks AWS IMDSv2 IPv6 address fd00:ec2::254 even when allowPrivate is true", async () => {
    expect(isBlockedEgressHost("fd00:ec2::254")).toBe(true);
    await expect(
      validateEgressUrl("http://[fd00:ec2::254]/latest/meta-data/", {
        allowHttp: true,
        allowPrivate: true,
      }),
    ).rejects.toThrow(/Blocked/i);
  });

  it("createBunPinnedFetch connects directly to pinned IP, preserves Host header, and fails closed on miss or blocked IP", async () => {
    let observedHost = "";
    const server = http.createServer((req, res) => {
      observedHost = req.headers.host || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ direct: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const bunFetch = await createBunPinnedFetch();

      // Cache miss must fail closed (never fall through to OS DNS)
      await expect(
        bunFetch(`http://unpinned-miss.invalid:${port}/test`, { method: "GET" }),
      ).rejects.toThrow(/DNS pin missing/i);

      // Pinned IMDSv2 IPv6 must be rejected even if manually pinned
      pinDnsResolution("imds-v6.invalid", "fd00:ec2::254", 6, true);
      await expect(
        bunFetch(`http://imds-v6.invalid:${port}/latest/meta-data/`, { method: "GET" }),
      ).rejects.toThrow(/Pinned address is blocked/i);

      // Valid pin connects directly to 127.0.0.1 and preserves Host header
      pinDnsResolution("bun-direct.invalid", "127.0.0.1", 4, true);
      const res = await bunFetch(`http://bun-direct.invalid:${port}/ping`, { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ direct: true });
      expect(observedHost).toBe(`bun-direct.invalid:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("createNodePinnedFetch fails closed on DNS cache miss", async () => {
    const nodeFetch = await createNodePinnedFetch();
    await expect(
      nodeFetch("http://unpinned-node-miss.invalid:80/test", { method: "GET" }),
    ).rejects.toThrow(/DNS pin missing/i);
  });
});

describe("2. GraphQL hardening — inverse loader & virtualCollections RBAC", () => {
  it("createInverseLoader applies publication filter and denies non-admin when collection read matrix denies", async () => {
    const findMany = vi.fn(async () => ({
      success: true,
      data: [{ _id: "child-1", parentId: "p-1", status: "publish" }],
    }));
    const mockDb = { crud: { findMany } } as unknown as Parameters<typeof createLoaders>[0];

    // Non-admin with explicit view: false matrix → returns [] without querying DB
    const restrictedLoaders = createLoaders(mockDb, "tenant-a", "published", {
      user: { _id: "u1", role: "editor" } as never,
      roles: [],
    });
    const deniedLoader = restrictedLoaders.createInverseLoader("secrets", "parentId", {
      editor: { view: false },
    });
    const deniedRows = await deniedLoader.load("p-1");
    expect(deniedRows).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();

    // Admin bypasses matrix, and publicationFilter="published" is applied to the query
    const adminLoaders = createLoaders(mockDb, "tenant-a", "published", {
      user: { _id: "a1", role: "admin", isAdmin: true } as never,
      roles: [],
    });
    const allowedLoader = adminLoaders.createInverseLoader("articles", "parentId", {
      editor: { view: false },
    });
    const allowedRows = await allowedLoader.load("p-1");
    expect(allowedRows).toHaveLength(1);
    expect(findMany).toHaveBeenCalledTimes(1);
    const queryArg = (findMany.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
    expect(queryArg.status).toBeDefined();
  });

  it("virtualCollections GraphQL resolver rejects unauthenticated and unauthorized users", async () => {
    const resolvers = virtualCollectionsResolvers({} as never, "tenant-a");

    await expect(resolvers.virtualCollections({}, {}, { user: null, roles: [] })).rejects.toThrow(
      /Authentication required/i,
    );

    await expect(
      resolvers.virtualCollections(
        {},
        {},
        {
          user: { _id: "u1", role: "viewer" } as never,
          roles: [{ _id: "viewer", name: "Viewer", permissions: ["media:read"] } as never],
        },
      ),
    ).rejects.toThrow(/Forbidden/i);
  });
});

describe("3. Webhook & automation redaction and preference denylist", () => {
  it("redactWebhook omits secret, sets hasSecret, and masks sensitive headers", () => {
    const hook: Webhook = {
      id: "wh-1",
      name: "Deploy",
      url: "https://hooks.example.com/deploy",
      events: ["entry:publish"],
      active: true,
      tenantId: "t1",
      secret: "super-secret-hmac",
      headers: {
        Authorization: "Bearer top-secret",
        "X-API-Key": "key-123",
        "Content-Type": "application/json",
      },
    };

    const redacted = redactWebhook(hook);
    expect("secret" in redacted).toBe(false);
    expect(redacted.hasSecret).toBe(true);
    expect(redacted.headers).toEqual({
      Authorization: REDACTED_PLACEHOLDER,
      "X-API-Key": REDACTED_PLACEHOLDER,
      "Content-Type": "application/json",
    });

    const noSecret = redactWebhook({ ...hook, secret: undefined });
    expect(noSecret.hasSecret).toBe(false);
  });

  it("mergeRedactedHeaders preserves existing values for [REDACTED] entries", () => {
    const merged = mergeRedactedHeaders(
      { Authorization: REDACTED_PLACEHOLDER, "X-Custom": "new-val" },
      { Authorization: "Bearer real-token", "X-Custom": "old-val" },
    );
    expect(merged).toEqual({
      Authorization: "Bearer real-token",
      "X-Custom": "new-val",
    });
  });

  it("redactAutomationFlow and restoreRedactedAutomationSecrets round-trip safely", () => {
    const flow = {
      id: "flow-1",
      name: "Notify",
      operations: [
        {
          id: "op-1",
          type: "webhook",
          config: {
            url: "https://hooks.example.com/a",
            secret: "flow-secret-xyz",
            headers: {
              Authorization: "Bearer flow-token",
              "Content-Type": "application/json",
            },
          },
        },
      ],
    };

    const redacted = redactAutomationFlow(flow);
    const opCfg = redacted.operations[0].config as Record<string, unknown>;
    expect("secret" in opCfg).toBe(false);
    expect(opCfg.hasSecret).toBe(true);
    expect((opCfg.headers as Record<string, string>).Authorization).toBe(REDACTED_PLACEHOLDER);
    expect((opCfg.headers as Record<string, string>)["Content-Type"]).toBe("application/json");

    // Client echoes back redacted payload on PATCH -> existing secret & header preserved
    const restored = restoreRedactedAutomationSecrets(
      redacted.operations,
      flow.operations,
    ) as Array<{ config: Record<string, unknown> }>;
    expect(restored[0].config.secret).toBe("flow-secret-xyz");
    expect((restored[0].config.headers as Record<string, string>).Authorization).toBe(
      "Bearer flow-token",
    );
  });

  it("handlePreferenceRoutes denies direct access to webhooks_config and automations_config", async () => {
    const adminEvent = makeEvent({
      method: "GET",
      url: "https://cms.local/api/preferences/webhooks_config?scope=system",
      user: { _id: "admin-1", role: "admin", isAdmin: true },
      isAdmin: true,
    });
    await expect(
      handlePreferenceRoutes(adminEvent, {} as never, "t1" as DatabaseId, [
        "preferences",
        "webhooks_config",
      ]),
    ).rejects.toMatchObject({ status: 403 });

    const autoEvent = makeEvent({
      method: "GET",
      url: "https://cms.local/api/preferences/automations_config?scope=system",
      user: { _id: "admin-1", role: "admin", isAdmin: true },
      isAdmin: true,
    });
    await expect(
      handlePreferenceRoutes(autoEvent, {} as never, "t1" as DatabaseId, [
        "preferences",
        "automations_config",
      ]),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("4. AI chat memory cross-user IDOR protection", () => {
  afterEach(() => {
    chatMemory.clearMirror();
  });

  it("assertConversationOwnership rejects user-* IDs belonging to another user or anonymous caller", () => {
    expect(assertConversationOwnership("user-alice", "alice")).toBe("user-alice");
    expect(() => assertConversationOwnership("user-victim", "attacker")).toThrow();
    try {
      assertConversationOwnership("user-victim", "attacker");
    } catch (err) {
      expect((err as { status?: number }).status).toBe(403);
    }
    try {
      assertConversationOwnership("user-victim", null);
    } catch (err) {
      expect((err as { status?: number }).status).toBe(403);
    }
  });

  it("chatMemory scopes keys by (tenant, userId, conversationId) so users cannot read each other's turns", async () => {
    await chatMemory.append(
      "tenant-1",
      "shared-conv",
      { role: "user", content: "alice secret" },
      "alice",
    );
    await chatMemory.append(
      "tenant-1",
      "shared-conv",
      { role: "user", content: "bob secret" },
      "bob",
    );

    const aliceTurns = await chatMemory.get("tenant-1", "shared-conv", "alice");
    const bobTurns = await chatMemory.get("tenant-1", "shared-conv", "bob");

    expect(aliceTurns.map((t) => t.content)).toEqual(["alice secret"]);
    expect(bobTurns.map((t) => t.content)).toEqual(["bob secret"]);

    // Resetting bob's conversation does not affect alice's
    await chatMemory.reset("tenant-1", "shared-conv", "bob");
    expect(
      (await chatMemory.get("tenant-1", "shared-conv", "alice")).map((t) => t.content),
    ).toEqual(["alice secret"]);
  });
});

describe("5. Handler-level admin & cross-tenant guards", () => {
  const nonAdminEvent = (url: string, body?: unknown) =>
    makeEvent({
      method: "POST",
      url,
      body,
      user: { _id: "editor-1", role: "editor", isAdmin: false },
      isAdmin: false,
    });

  it("rejects non-admin callers on migrations, config, backups, importer, export, and import handlers", async () => {
    const tid = "tenant-a" as DatabaseId;

    await expect(
      handleMigrationRoutes(
        nonAdminEvent("https://cms.local/api/migrations/status"),
        {} as never,
        tid,
        ["migrations", "status"],
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleConfigRoutes(nonAdminEvent("https://cms.local/api/config/status"), {} as never, tid, [
        "config",
        "status",
      ]),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleBackupRoutes(nonAdminEvent("https://cms.local/api/backups"), {} as never, tid, [
        "backups",
      ]),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleImporterRoutes(nonAdminEvent("https://cms.local/api/importer", {}), {} as never, tid, [
        "importer",
      ]),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleExportRoutes(nonAdminEvent("https://cms.local/api/export", {}), {} as never, tid, [
        "export",
      ]),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleImportRoutes(nonAdminEvent("https://cms.local/api/import/full", {}), {} as never, tid, [
        "import",
        "full",
      ]),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects cross-tenant body.tenantId on POST /api/system/refresh for tenant-scoped admins", async () => {
    const tenantAdminEvent = makeEvent({
      method: "POST",
      url: "https://cms.local/api/system/refresh",
      body: { tenantId: "tenant-victim" },
      user: { _id: "tadmin-1", role: "admin", isAdmin: true, tenantId: "tenant-a" },
      isAdmin: true,
      roles: [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-a" }],
    });

    await expect(
      handleSystemMgmtRoutes(
        tenantAdminEvent,
        { system: { refresh: vi.fn() } } as never,
        "tenant-a" as DatabaseId,
        ["system", "refresh"],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects unstored forged body.plan on POST /api/migrations/apply for non-system admins", async () => {
    const tenantAdminEvent = makeEvent({
      method: "POST",
      url: "https://cms.local/api/migrations/apply",
      body: { plan: { planId: "forged-1", collectionId: "posts", operations: [] } },
      user: { _id: "tadmin-1", role: "admin", isAdmin: true, tenantId: "tenant-a" },
      isAdmin: true,
      roles: [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-a" }],
    });

    await expect(
      handleMigrationRoutes(tenantAdminEvent, {} as never, "tenant-a" as DatabaseId, [
        "migrations",
        "apply",
      ]),
    ).rejects.toMatchObject({ status: 403 });
  });
});
