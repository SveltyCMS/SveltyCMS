/**
 * @file tests/unit/security/content-webmcp-hardening.test.ts
 * @description Regression tests for Wave C security hardening:
 *   1. WebMCP `scaffold_widget` Draft-by-Default Airgap & `widget-scaffolder` code-injection/path-traversal guards
 *   2. WebMCP `list_entries` & `create_entry` PROTECTED_COLLECTIONS + LocalCMS routing (FLAC/omit redaction)
 *   3. `ContentPackageService` sensitive-collection expansion, fail-closed import validation, tenantId strip on update, export RBAC/matrix/publication/redaction
 *   4. Revisions access gate (`findById`), tenant scoping on `getHistory`, and unconditional snapshot redaction
 *   5. Search endpoints (`handleGlobalSearch` isAdmin fix, `handleSemanticSearch` tenant/type RBAC, `executeSearch` matrix/ownership/guarded-filter)
 *   6. Bulk clone IDOR (`executeFindByIds` matrix, ownership, publication clamp)
 *   7. Automations `set_field` / `agentic_task` protected-field rejection & execution log redaction
 *   8. Drafts `rollbackDraft` redaction, `scheduledPublishHandler` lock/RBAC re-check, `handleCollectionReorder` RBAC & prototype-pollution guard
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

// ─── Hoisted mocks ────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  fsMkdir: vi.fn().mockResolvedValue(undefined),
  fsWriteFile: vi.fn().mockResolvedValue(undefined),
  semanticSearch: vi.fn().mockResolvedValue([]),
  setCollectionOrder: vi.fn().mockResolvedValue(undefined),
  aiProcess: vi.fn().mockResolvedValue("AI output"),
  dbAdapter: null as unknown as Record<string, unknown>,
  contentStoreSchemas: new Map<string, Schema>(),
  workflowAssertPublishAllowed: vi.fn().mockResolvedValue(undefined),
  webhookTrigger: vi.fn(),
  cacheInvalidateCollection: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node:fs/promises", () => ({
  default: { mkdir: mocks.fsMkdir, writeFile: mocks.fsWriteFile },
  mkdir: mocks.fsMkdir,
  writeFile: mocks.fsWriteFile,
}));

vi.mock("@src/services/intelligence/semantic-index", () => ({
  semanticSearch: mocks.semanticSearch,
}));

vi.mock("@utils/collection-order.server", () => ({
  setCollectionOrder: mocks.setCollectionOrder,
}));

vi.mock("@src/services/core/ai-service", () => ({
  aiService: {
    process: mocks.aiProcess,
    translate: mocks.aiProcess,
    enrichText: mocks.aiProcess,
  },
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return mocks.dbAdapter;
  },
  getDb: () => mocks.dbAdapter,
}));

vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: {
    getCollections: () => [...mocks.contentStoreSchemas.values()],
    getCollection: (id: string) =>
      mocks.contentStoreSchemas.get(id) ??
      [...mocks.contentStoreSchemas.values()].find((s) => s._id === id || s.name === id) ??
      null,
  },
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: {
    assertPublishAllowed: mocks.workflowAssertPublishAllowed,
  },
}));

vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: {
    trigger: mocks.webhookTrigger,
    dispatchDelivery: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    invalidateCollection: mocks.cacheInvalidateCollection,
    bumpCollectionEpoch: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    clearByPattern: vi.fn().mockResolvedValue(undefined),
  },
}));

import { scaffoldWidget } from "@src/services/intelligence/ai-codegen/widget-scaffolder";
import { registerBuilderServerTools } from "@src/plugins/webmcp/tools/builder.server";
import { registerServerTools } from "@src/plugins/webmcp/tools/content.server";
import { getServerTool } from "@src/plugins/webmcp/tool-registry";
import { contentPackageService } from "@src/services/core/content-package-service";
import { createChecksum } from "@utils/security/checksum";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { HistoryService } from "@src/services/content/history-service";
import { executeSearch } from "@src/services/sdk/namespaces/collections/find-many";
import { executeFindByIds } from "@src/services/sdk/namespaces/collections/bulk-operations";
import { handleContentRoutes } from "@src/routes/api/[...path]/handlers/content";
import { handleCollectionsRoutes } from "@src/routes/api/[...path]/handlers/collections";
import { AutomationService } from "@src/services/background/automation/automation-service";
import { DraftsNamespace } from "@src/services/sdk/namespaces/drafts-namespace";
import { scheduledPublishHandler } from "@src/services/background/jobs/scheduled-jobs";
import { version as CMS_VERSION } from "@root/package.json";

// ─── 1. WebMCP scaffold_widget & widget-scaffolder ────────────────────────

describe("1. WebMCP scaffold_widget & widget-scaffolder hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerBuilderServerTools();
  });

  it("scaffold_widget MCP tool returns a preview/proposal and never writes to disk", async () => {
    const tool = getServerTool("scaffold_widget");
    expect(tool).toBeDefined();

    const result = (await (tool!.handler as (input: unknown) => Promise<Record<string, unknown>>)({
      name: "PriceBadge",
      label: "Price Badge",
      description: "Displays formatted price",
      fields: [{ name: "amount", label: "Amount", type: "number", required: true }],
    })) as {
      success: boolean;
      written: boolean;
      proposedOutputDir: string;
      files: Record<string, string>;
    };

    expect(result.success).toBe(true);
    expect(result.written).toBe(false);
    expect(result.proposedOutputDir).toContain("price-badge");
    expect(result.files["index.ts"]).toContain('Name: "PriceBadge"');
    expect(result.files["input.svelte"]).toContain("amount");
    expect(result.files["display.svelte"]).toContain("value.amount");
    expect(mocks.fsMkdir).not.toHaveBeenCalled();
    expect(mocks.fsWriteFile).not.toHaveBeenCalled();
  });

  it("rejects caller-supplied outputDir to prevent arbitrary file write", () => {
    expect(() =>
      scaffoldWidget({
        name: "SafeWidget",
        label: "Safe",
        description: "desc",
        fields: [{ name: "title", label: "Title", type: "text" }],
        outputDir: "../../etc/cron.d",
      }),
    ).toThrow(/outputDir/i);
  });

  it("rejects invalid widget or field identifiers (code injection)", () => {
    expect(() =>
      scaffoldWidget({
        name: "Evil; process.exit(1)",
        label: "Evil",
        description: "desc",
        fields: [{ name: "title", label: "Title", type: "text" }],
      }),
    ).toThrow(/Invalid widget name/i);

    expect(() =>
      scaffoldWidget({
        name: "GoodWidget",
        label: "Good",
        description: "desc",
        fields: [{ name: "bad};console.log(1)//", label: "Bad", type: "text" }],
      }),
    ).toThrow(/Invalid field name/i);
  });

  it("escapes string literals via JSON.stringify so quotes/script tags cannot break out", () => {
    const maliciousLabel = 'Label"; alert(1); // </script>';
    const res = scaffoldWidget({
      name: "QuotedWidget",
      label: maliciousLabel,
      description: 'Desc */ globalThis.pwn = 1; /* "',
      fields: [{ name: "note", label: maliciousLabel, type: "text", required: true }],
    });

    expect(res.definition).toContain(`label: ${JSON.stringify(maliciousLabel)}`);
    expect(res.definition).toContain(
      `minLength(1, ${JSON.stringify(`${maliciousLabel} is required`)})`,
    );
    expect(res.input).toContain(`label={${JSON.stringify(maliciousLabel)}}`);
    expect(res.display).toContain(`aria-label={${JSON.stringify(`${maliciousLabel} display`)}}`);
    // JSDoc comment must escape `*/` so it cannot terminate the comment block
    expect(res.definition).toContain('* @description Desc *\\/ globalThis.pwn = 1; /* "');
    expect(res.definition).toContain(
      `description: ${JSON.stringify('Desc */ globalThis.pwn = 1; /* "')}`,
    );
  });
});

// ─── 2. WebMCP list_entries & create_entry ────────────────────────────────

describe("2. WebMCP list_entries & create_entry hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks PROTECTED_COLLECTIONS and unregistered collections without calling db.crud", async () => {
    const findMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const insert = vi.fn().mockResolvedValue({ success: true, data: {} });
    const db = {
      collection: {
        getSchema: vi.fn().mockResolvedValue({ success: false, data: null }),
        listSchemas: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "articles", name: "articles", fields: [] }],
        }),
      },
      crud: { findMany, insert },
    } as unknown as IDBAdapter;

    registerServerTools(db);
    const listTool = getServerTool("list_entries")!;
    const createTool = getServerTool("create_entry")!;

    const resUsers = (await (
      listTool.handler as (...a: unknown[]) => Promise<Record<string, unknown>>
    )("users", {}, "t1")) as { success: boolean; message: string };
    expect(resUsers.success).toBe(false);
    expect(resUsers.message).toMatch(/protected/i);

    const resUnreg = (await (
      createTool.handler as (...a: unknown[]) => Promise<Record<string, unknown>>
    )("auth_sessions", { token: "hijack" }, "t1")) as { success: boolean; message: string };
    expect(resUnreg.success).toBe(false);
    expect(resUnreg.message).toMatch(/not a registered/i);

    expect(findMany).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("routes list_entries through LocalCMS and redacts omit:true fields", async () => {
    const schema: Schema = {
      _id: "articles",
      name: "articles",
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "secretNote",
          name: "secretNote",
          type: "text",
          omit: true,
        } as never,
      ],
    };
    const db = {
      collection: {
        getSchema: vi.fn().mockResolvedValue({ success: true, data: schema }),
        listSchemas: vi.fn().mockResolvedValue({ success: true, data: [schema] }),
      },
      crud: {
        findMany: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "a1", title: "Public", secretNote: "TOP_SECRET", status: "publish" }],
        }),
        insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "a2" } }),
      },
    } as unknown as IDBAdapter;

    registerServerTools(db);
    const listTool = getServerTool("list_entries")!;
    const res = (await (
      listTool.handler as (...a: unknown[]) => Promise<{
        success: boolean;
        data?: Array<Record<string, unknown>>;
      }>
    )("articles", {}, "t1"))!;

    expect(res.success).toBe(true);
    expect(res.data?.[0]?.title).toBe("Public");
    expect(res.data?.[0]?.secretNote).toBeUndefined();
  });
});

// ─── 2b. WebMCP content server edge paths ─────────────────────────────────

describe("2b. WebMCP content server edge paths", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("handles non-envelope listings, maps schema fields, and surfaces failures", async () => {
    const plainDb = {
      collection: { listSchemas: vi.fn().mockResolvedValue([]) },
    } as unknown as IDBAdapter;
    registerServerTools(plainDb);
    await expect(
      getServerTool("get_collections")!.invoke!({}, { tenantId: "t1" } as never),
    ).resolves.toEqual({ collections: [] });

    const richDb = {
      collection: {
        listSchemas: vi.fn().mockResolvedValue({
          success: true,
          data: [
            {
              _id: "posts",
              name: "posts",
              label: "Posts",
              description: "Articles",
              instructions: "Use short titles",
              fields: [
                {
                  label: "Only Label",
                  widget: "text",
                  required: true,
                  agentInstructions: "Keep it short",
                },
                { name: "title", type: "text", instructions: "Max 80 chars" },
              ],
            },
          ],
        }),
      },
    } as unknown as IDBAdapter;
    registerServerTools(richDb);
    const rich = (await getServerTool("get_collections")!.invoke!({}, {
      tenantId: "t1",
    } as never)) as { collections: Array<{ id: string; fields: Array<Record<string, unknown>> }> };
    expect(rich.collections[0].id).toBe("posts");
    expect(rich.collections[0].fields[0]).toMatchObject({
      name: "Only Label",
      type: "text",
      required: true,
      instructions: "Keep it short",
    });
    expect(rich.collections[0].fields[1]).toMatchObject({
      name: "title",
      type: "text",
      instructions: "Max 80 chars",
    });

    const errorDb = {
      collection: { listSchemas: vi.fn().mockRejectedValue(new Error("schema store offline")) },
    } as unknown as IDBAdapter;
    registerServerTools(errorDb);
    await expect(
      getServerTool("get_collections")!.invoke!({}, { tenantId: "t1" } as never),
    ).resolves.toEqual({ error: "schema store offline" });

    const stringErrorDb = {
      collection: { listSchemas: vi.fn().mockRejectedValue("plain failure") },
    } as unknown as IDBAdapter;
    registerServerTools(stringErrorDb);
    await expect(
      getServerTool("get_collections")!.invoke!({}, { tenantId: "t1" } as never),
    ).resolves.toEqual({ error: "plain failure" });
  });

  it("returns direct schemas, reports missing collections, and catches lookup failures", async () => {
    const schema = {
      _id: "posts",
      name: "posts",
      label: "Posts",
      description: "Articles",
      agentInstructions: "Agent guide",
      fields: [{ name: "title" }],
      singleton: false,
      status: "publish",
    };
    const directDb = {
      collection: { getSchema: vi.fn().mockResolvedValue(schema) },
    } as unknown as IDBAdapter;
    registerServerTools(directDb);
    await expect(
      getServerTool("get_collection_schema")!.invoke!({ collectionId: "posts" }, {
        tenantId: "t1",
      } as never),
    ).resolves.toMatchObject({
      collectionId: "posts",
      name: "posts",
      instructions: "Agent guide",
      fields: [{ name: "title" }],
      singleton: false,
      status: "publish",
    });

    const missingDb = {
      collection: { getSchema: vi.fn().mockResolvedValue({ success: true, data: null }) },
    } as unknown as IDBAdapter;
    registerServerTools(missingDb);
    await expect(
      getServerTool("get_collection_schema")!.invoke!({ collectionId: "missing" }, {
        tenantId: "t1",
      } as never),
    ).resolves.toEqual({ error: "Collection 'missing' not found" });

    const failingDb = {
      collection: { getSchema: vi.fn().mockRejectedValue(new Error("lookup exploded")) },
    } as unknown as IDBAdapter;
    registerServerTools(failingDb);
    await expect(
      getServerTool("get_collection_schema")!.invoke!({ collectionId: "posts" }, {
        tenantId: "t1",
      } as never),
    ).resolves.toEqual({ error: "lookup exploded" });
  });

  it("returns per-collection instructions, reports unknown collections, and catches failures", async () => {
    const listedDb = {
      collection: {
        listSchemas: vi.fn().mockResolvedValue({
          success: true,
          data: [
            {
              _id: "posts",
              name: "posts",
              instructions: "Main guide",
              fields: [
                { name: "title", instructions: "Short" },
                { label: "Summary", agentInstructions: "Plain" },
                { name: "plain" },
              ],
            },
            { _id: "pages", name: "pages", fields: [] },
          ],
        }),
      },
    } as unknown as IDBAdapter;
    registerServerTools(listedDb);
    const tool = getServerTool("get_agent_instructions")!;
    await expect(
      tool.invoke!({ collectionId: "posts" }, { tenantId: "t1" } as never),
    ).resolves.toMatchObject({
      collection: "posts",
      instructions: "Main guide",
      fieldInstructions: [
        { field: "title", instructions: "Short" },
        { field: "Summary", instructions: "Plain" },
      ],
    });
    await expect(
      tool.invoke!({ collectionId: "nope" }, { tenantId: "t1" } as never),
    ).resolves.toEqual({ error: "Collection 'nope' not found" });
    await expect((tool.handler as () => Promise<unknown>)()).resolves.toMatchObject({
      instructions: [{ collection: "posts" }, { collection: "pages" }],
    });

    const failingDb = {
      collection: { listSchemas: vi.fn().mockRejectedValue(new Error("instructions unavailable")) },
    } as unknown as IDBAdapter;
    registerServerTools(failingDb);
    await expect(
      getServerTool("get_agent_instructions")!.invoke!({}, { tenantId: "t1" } as never),
    ).resolves.toEqual({ error: "instructions unavailable" });
  });

  it("rejects a protected schema resolved behind an alias", async () => {
    const usersSchema = { _id: "users", name: "users", fields: [] };
    const db = {
      collection: {
        getSchema: vi.fn().mockResolvedValue({ success: true, data: usersSchema }),
        listSchemas: vi.fn().mockResolvedValue({ success: true, data: [usersSchema] }),
      },
    } as unknown as IDBAdapter;
    registerServerTools(db);

    const res = (await (
      getServerTool("list_entries")!.handler as (
        ...a: unknown[]
      ) => Promise<Record<string, unknown>>
    )("public-alias", {}, "t1")) as { success: boolean; message: string };

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/protected/i);
  });

  it("applies status filters and catches list/create failures", async () => {
    const schema = { _id: "articles", name: "articles", fields: [] };
    const okDb = {
      collection: {
        getSchema: vi.fn().mockResolvedValue({ success: true, data: schema }),
        listSchemas: vi.fn().mockResolvedValue({ success: true, data: [schema] }),
      },
      crud: {
        findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
        insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "x" } }),
      },
    } as unknown as IDBAdapter;
    registerServerTools(okDb);
    const filtered = (await (
      getServerTool("list_entries")!.handler as (...a: unknown[]) => Promise<{ success: boolean }>
    )("articles", { status: "published" }, "t1", "actor-1"))!;
    expect(filtered.success).toBe(true);

    const failingDb = {
      collection: { getSchema: vi.fn().mockRejectedValue(new Error("list lookup failed")) },
    } as unknown as IDBAdapter;
    registerServerTools(failingDb);
    const listError = (await (
      getServerTool("list_entries")!.handler as (
        ...a: unknown[]
      ) => Promise<Record<string, unknown>>
    )("articles", {}, "t1")) as { success: boolean; message: string };
    expect(listError).toEqual({ success: false, message: "list lookup failed" });

    const createError = (await (
      getServerTool("create_entry")!.handler as (
        ...a: unknown[]
      ) => Promise<Record<string, unknown>>
    )("articles", { title: "x" }, "t1")) as { success: boolean; message: string };
    expect(createError).toEqual({ success: false, message: "list lookup failed" });
  });

  it("routes list/create tool invocations through the cached LocalCMS", async () => {
    const schema = { _id: "articles", name: "articles", fields: [] };
    const db = {
      collection: {
        getSchema: vi.fn(async (collectionId: string) => ({
          success: true,
          data: { ...schema, _id: collectionId, name: collectionId },
        })),
        listSchemas: vi.fn(async () => ({ success: true, data: [schema] })),
      },
      crud: {
        findMany: vi.fn(async () => ({ success: true, data: [] })),
        insert: vi.fn(async (_collection: string, data: unknown) => ({
          success: true,
          data: { ...(data as Record<string, unknown>), _id: "entry-1" },
        })),
      },
    } as unknown as IDBAdapter;
    registerServerTools(db);
    const context = { tenantId: "t1", apiKey: { userId: "actor-9" } } as never;

    await expect(
      getServerTool("list_entries")!.invoke!({ collectionId: "articles" }, context),
    ).resolves.toMatchObject({ success: true });

    const previousDisableOutbox = process.env.DISABLE_OUTBOX;
    process.env.DISABLE_OUTBOX = "true";
    let created: unknown;
    try {
      created = await getServerTool("create_entry")!.invoke!(
        {
          collectionId: "articles",
          data: {
            title: "Agent draft",
            status: "published",
            tenantId: "evil-tenant",
            tenant_id: "evil_tenant",
          },
        },
        context,
      );
    } finally {
      if (previousDisableOutbox === undefined) delete process.env.DISABLE_OUTBOX;
      else process.env.DISABLE_OUTBOX = previousDisableOutbox;
    }
    expect((created as { success: boolean }).success, JSON.stringify(created)).toBe(true);
    expect(created).toMatchObject({ data: { status: "draft" } });
    const insertCalls = (db as unknown as { crud: { insert: ReturnType<typeof vi.fn> } }).crud
      .insert.mock.calls;
    const insertedData = insertCalls[0][1] as Record<string, unknown>;
    expect(insertedData.status).toBe("draft");
    expect(insertedData.tenantId).toBe("t1");
    expect(insertedData.tenant_id).toBeUndefined();
  });
});

// ─── 3. ContentPackageService hardening ───────────────────────────────────

describe("3. ContentPackageService import/export hardening", () => {
  const articlesSchema: Schema = {
    _id: "articles",
    name: "articles",
    fields: [
      { db_fieldName: "title", name: "title", type: "text" } as never,
      {
        db_fieldName: "internalSecret",
        name: "internalSecret",
        type: "text",
        omit: true,
      } as never,
    ],
    permissions: {
      viewer: { view: false, edit: false, write: false },
      editor: { view: true, edit: true, write: false },
    },
  } as unknown as Schema;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.contentStoreSchemas.clear();
    mocks.contentStoreSchemas.set("articles", articlesSchema);
    mocks.dbAdapter = {
      type: "sqlite",
      crud: {
        count: vi.fn().mockResolvedValue({ success: true, data: 1 }),
        findMany: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "e1", title: "Hello", internalSecret: "HIDDEN", status: "publish" }],
        }),
        insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "e2" } }),
        update: vi.fn().mockResolvedValue({ success: true, data: { _id: "e1" } }),
      },
    };
  });

  async function buildSignedPackage(collections: Record<string, string>, tenantId = "t1") {
    const manifestBase = {
      schemaVersion: 1,
      operationType: "content-export" as const,
      cmsVersion: CMS_VERSION,
      adapter: "sqlite",
      tenantId,
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: "admin",
      resources: Object.fromEntries(Object.keys(collections).map((k) => [k, 1])),
    };
    const checksums: Record<string, string> = {
      "manifest.json": await createChecksum(manifestBase),
    };
    for (const [k, v] of Object.entries(collections)) {
      checksums[`collections/${k}.ndjson`] = await createChecksum(v);
    }
    return {
      manifest: { ...manifestBase, checksums },
      collections,
      relationMap: {},
      mediaMap: {},
      checksums,
    };
  }

  it("blocks expanded SENSITIVE_COLLECTIONS and unregistered schemas (fail closed)", async () => {
    for (const sensitive of [
      "auth_users",
      "auth_roles",
      "auth_sessions",
      "auth_api_keys",
      "roles",
      "system_settings",
      "system_webhooks",
      "system_automations",
      "plugin_settings",
      "tenants",
      "content_nodes",
      "content_drafts",
    ]) {
      const pkg = await buildSignedPackage({ [sensitive]: '{"_id":"1"}' });
      const validation = await contentPackageService.validateImport(pkg, { tenantId: "t1" });
      expect(validation.valid).toBe(false);
      expect(validation.errors.some((e) => e.includes(sensitive))).toBe(true);
    }

    const unknownPkg = await buildSignedPackage({ unregistered_table: '{"_id":"1"}' });
    const unknownVal = await contentPackageService.validateImport(unknownPkg, { tenantId: "t1" });
    expect(unknownVal.valid).toBe(false);
    expect(unknownVal.errors.some((e) => e.includes("unregistered_table"))).toBe(true);
    await expect(contentPackageService.planImport(unknownPkg, { tenantId: "t1" })).rejects.toThrow(
      /Import validation failed/i,
    );
  });

  it("strips attacker-supplied tenantId on applyImport update", async () => {
    (mocks.dbAdapter.crud as { findMany: ReturnType<typeof vi.fn> }).findMany.mockResolvedValueOnce(
      {
        success: true,
        data: [{ _id: "existing-1", slug: "post-1", tenantId: "t1" }],
      },
    );

    const pkg = await buildSignedPackage({
      articles: JSON.stringify({
        _id: "src-1",
        slug: "post-1",
        title: "Updated",
        tenantId: "victim-tenant",
        tenant_id: "victim-tenant",
      }),
    });

    const plan = await contentPackageService.planImport(pkg, {
      tenantId: "t1",
      duplicateStrategy: "update",
      userId: "u1",
    });

    const res = await contentPackageService.applyImport(plan.planId, {
      tenantId: "t1",
      userId: "u1",
      background: false,
    });

    expect(res.success).toBe(true);
    const updateMock = (mocks.dbAdapter.crud as { update: ReturnType<typeof vi.fn> }).update;
    expect(updateMock).toHaveBeenCalledTimes(1);
    const updatePayload = updateMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(updatePayload.tenantId).toBe("t1");
    expect(updatePayload.tenant_id).toBeUndefined();
  });

  it("enforces matrix deny, publication clamp, and redactRecord during runExport for non-admins", async () => {
    // Viewer denied by permission matrix → collection skipped
    const deniedPkg = await contentPackageService.runExport({
      collections: ["articles"],
      tenantId: "t1",
      user: { _id: "u-viewer", role: "viewer", isAdmin: false } as never,
      roles: [],
    });
    expect(Object.keys(deniedPkg.collections)).toHaveLength(0);

    // Editor allowed by matrix → publication clamped and omit:true field redacted
    const editorPkg = await contentPackageService.runExport({
      collections: ["articles"],
      tenantId: "t1",
      user: { _id: "u-editor", role: "editor", isAdmin: false } as never,
      roles: [],
    });
    const findManyMock = (mocks.dbAdapter.crud as { findMany: ReturnType<typeof vi.fn> }).findMany;
    const exportFilter = findManyMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(exportFilter.status).toBeDefined();

    const exportedRow = JSON.parse(editorPkg.collections.articles ?? "{}") as Record<
      string,
      unknown
    >;
    expect(exportedRow.title).toBe("Hello");
    expect(exportedRow.internalSecret).toBeUndefined();
  });
});

// ─── 4. Revisions access gate, tenantId, and snapshot redaction ───────────

describe("4. Revisions access gate & redaction hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("gates getRevisions with findById and denies unreadable entries", async () => {
    const adapter = {
      content: {
        revisions: {
          getHistory: vi.fn().mockResolvedValue({ success: true, data: { items: [] } }),
        },
      },
    } as unknown as IDBAdapter;
    const ns = new CollectionsNamespace(adapter);
    const findByIdSpy = vi
      .spyOn(ns, "findById")
      .mockResolvedValue({ success: false, data: null } as never);

    const res = await ns.getRevisions("posts", "entry-secret", {
      tenantId: "t1" as never,
      user: { _id: "u2", role: "editor" } as never,
    });

    expect(findByIdSpy).toHaveBeenCalledWith(
      "posts",
      "entry-secret",
      expect.objectContaining({ tenantId: "t1", bypassCache: true }),
    );
    expect(res.success).toBe(false);
    expect(adapter.content.revisions.getHistory as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("passes tenantId to dbAdapter.content.revisions.getHistory in HistoryService", async () => {
    const getHistory = vi.fn().mockResolvedValue({ success: true, data: { items: [] } });
    const adapter = {
      crud: { findMany: vi.fn().mockResolvedValue({ success: true, data: [{ _id: "e1" }] }) },
      content: { revisions: { getHistory } },
    } as unknown as IDBAdapter;

    // Mock contentSystem.getCollection via content/index.server
    const { contentSystem } = await import("@src/content/index.server");
    const spy = vi
      .spyOn(contentSystem, "getCollection")
      .mockResolvedValue({ _id: "posts", name: "posts", fields: [] } as never);

    await HistoryService.getRevisions({
      collectionId: "posts",
      entryId: "e1",
      tenantId: "tenant-xyz",
      dbAdapter: adapter,
      page: 1,
      limit: 10,
    });

    spy.mockRestore();
    expect(getHistory).toHaveBeenCalledWith(
      "e1",
      expect.objectContaining({ page: 1, pageSize: 10, tenantId: "tenant-xyz" }),
    );
  });

  it("redacts revision snapshots even when user is null/undefined", async () => {
    const schema: Schema = {
      _id: "posts",
      name: "posts",
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "secret",
          name: "secret",
          type: "text",
          omit: true,
        } as never,
      ],
    };
    const adapter = {
      content: {
        revisions: {
          getHistory: vi.fn().mockResolvedValue({
            success: true,
            data: { items: [{ version: 1, data: { title: "Hi", secret: "LEAK" } }] },
          }),
          get: vi.fn().mockResolvedValue({
            success: true,
            data: { version: 1, data: { title: "Hi", secret: "LEAK" } },
          }),
        },
      },
      crud: { findMany: vi.fn().mockResolvedValue({ success: true, data: [{ _id: "e1" }] }) },
    } as unknown as IDBAdapter;

    const { contentSystem } = await import("@src/content/index.server");
    const csSpy = vi.spyOn(contentSystem, "getCollection").mockResolvedValue(schema as never);

    const ns = new CollectionsNamespace(adapter, {
      getCollection: () => schema,
      getCollections: () => [schema],
    } as unknown as typeof contentSystem);
    vi.spyOn(ns, "findById").mockResolvedValue({ success: true, data: { _id: "e1" } } as never);

    const res = (await ns.getRevisions("posts", "e1", {
      tenantId: "t1" as never,
      user: undefined,
    })) as { success: boolean; data?: { items?: Array<{ data?: Record<string, unknown> }> } };

    csSpy.mockRestore();
    expect(res.success).toBe(true);
    expect(res.data?.items?.[0]?.data?.title).toBe("Hi");
    expect(res.data?.items?.[0]?.data?.secret).toBeUndefined();
  });

  it("short-circuits getRevisions when the entry id is empty", async () => {
    const adapter = {
      content: { revisions: { getHistory: vi.fn() } },
    } as unknown as IDBAdapter;
    const ns = new CollectionsNamespace(adapter);
    const findByIdSpy = vi
      .spyOn(ns, "findById")
      .mockResolvedValue({ success: true, data: { _id: "e1" } } as never);

    const res = await ns.getRevisions("posts", "", { tenantId: "t1" as never });

    expect(res).toEqual({
      success: false,
      error: { message: "Entry not found" },
      data: { items: [], total: 0 },
    });
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(adapter.content.revisions.getHistory as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("redacts non-integer legacy revision rows without snapshot reconstruction", async () => {
    const schema: Schema = {
      _id: "posts",
      name: "posts",
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "secret",
          name: "secret",
          type: "text",
          omit: true,
        } as never,
      ],
    };
    const adapter = {
      content: {
        revisions: {
          getHistory: vi.fn().mockResolvedValue({
            success: true,
            data: {
              items: [
                { version: 0, data: { title: "Legacy", secret: "LEAK" } },
                { version: 1, data: { title: "Snap", secret: "SNAP_LEAK" } },
              ],
            },
          }),
          get: vi.fn().mockResolvedValue({
            success: true,
            data: { version: 1, data: { title: "Snap", secret: "SNAP_LEAK" } },
          }),
        },
      },
      crud: { findMany: vi.fn().mockResolvedValue({ success: true, data: [{ _id: "e1" }] }) },
    } as unknown as IDBAdapter;

    const { contentSystem } = await import("@src/content/index.server");
    const csSpy = vi.spyOn(contentSystem, "getCollection").mockResolvedValue(schema as never);

    const ns = new CollectionsNamespace(adapter, {
      getCollection: () => schema,
      getCollections: () => [schema],
    } as unknown as typeof contentSystem);
    vi.spyOn(ns, "findById").mockResolvedValue({ success: true, data: { _id: "e1" } } as never);

    const res = (await ns.getRevisions("posts", "e1", {
      tenantId: "t1" as never,
      user: undefined,
    })) as { success: boolean; data?: { items?: Array<{ data?: Record<string, unknown> }> } };

    csSpy.mockRestore();
    expect(res.success).toBe(true);
    expect(res.data?.items?.[0]?.data?.title).toBe("Legacy");
    expect(res.data?.items?.[0]?.data?.secret).toBeUndefined();
    expect(res.data?.items?.[1]?.data?.title).toBe("Snap");
    expect(res.data?.items?.[1]?.data?.secret).toBeUndefined();
  });
});

// ─── 5. Search endpoints hardening ────────────────────────────────────────

describe("5. Search endpoints hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("handleGlobalSearch uses event.locals.isAdmin === true (not !!user) and passes user/roles", async () => {
    const searchMock = vi.fn().mockResolvedValue({ success: true, data: [] });
    const cms = { collections: { search: searchMock } } as never;
    const nonAdminUser = { _id: "u1", role: "editor", isAdmin: false };
    const roles = [{ _id: "editor", name: "editor", permissions: [] }];
    const event = {
      request: new Request("http://localhost/api/search?q=test&status=draft"),
      url: new URL("http://localhost/api/search?q=test&status=draft"),
      locals: { user: nonAdminUser, roles, isAdmin: false },
    } as never;

    await handleContentRoutes(event, cms, "t1" as never, ["search"]);

    expect(searchMock).toHaveBeenCalledWith(
      "test",
      expect.objectContaining({
        isAdmin: false,
        user: nonAdminUser,
        roles,
        tenantId: "t1",
      }),
    );
  });

  it("handleSemanticSearch passes tenantId and excludes user/admin-page types for non-admins", async () => {
    const cms = {} as never;
    const eventNonAdmin = {
      request: new Request("http://localhost/api/search?mode=semantic&q=hello"),
      url: new URL("http://localhost/api/search?mode=semantic&q=hello"),
      locals: { user: { _id: "u1", role: "editor", isAdmin: false }, isAdmin: false },
    } as never;

    await handleContentRoutes(eventNonAdmin, cms, "tenant-42" as never, ["search"]);

    expect(mocks.semanticSearch).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({
        tenantId: "tenant-42",
        types: ["collection", "entry", "media"],
      }),
    );
  });

  it("executeSearch skips matrix-denied collections, applies ownershipFilter, and strips guarded filters", async () => {
    const deniedCol: Schema = {
      _id: "secret_col",
      name: "secret_col",
      fields: [],
      permissions: { editor: { view: false, edit: false, write: false } },
    } as unknown as Schema;

    const ownedCol: Schema = {
      _id: "notes",
      name: "notes",
      ownership: { field: "createdBy" },
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "salary",
          name: "salary",
          type: "number",
          omit: true,
        } as never,
      ],
    } as unknown as Schema;

    const findMany = vi.fn().mockResolvedValue({ success: true, data: [] });
    const ctx = {
      _dbAdapter: { crud: { findMany } } as unknown as IDBAdapter,
      getContentSystem: async () => ({
        getCollections: async () => [deniedCol, ownedCol],
        getCollection: async (id: string) => (id === "notes" ? ownedCol : deniedCol),
      }),
      getCollectionName: (id: string) => `collection_${id}`,
    } as never;

    await executeSearch(ctx, "hello", {
      tenantId: "t1" as never,
      user: { _id: "user-7", role: "editor", isAdmin: false } as never,
      roles: [],
      filter: { salary: 999999, title: "hello" },
    });

    // Only `collection_notes` should be queried (secret_col skipped by matrix)
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]?.[0]).toBe("collection_notes");
    const appliedFilter = findMany.mock.calls[0]?.[1] as Record<string, unknown>;
    // Ownership filter enforced
    expect(appliedFilter.createdBy).toBe("user-7");
    // Guarded field stripped from filter oracle
    expect(appliedFilter.salary).toBeUndefined();
  });
});

// ─── 6. Bulk clone IDOR (executeFindByIds) ────────────────────────────────

describe("6. executeFindByIds IDOR hardening", () => {
  it("enforces matrix deny, ownershipFilter, and publication clamp when !system", async () => {
    const ownedSchema: Schema = {
      _id: "posts",
      name: "posts",
      ownership: { field: "createdBy" },
      fields: [{ db_fieldName: "title", name: "title", type: "text" } as never],
      permissions: {
        denied_role: { view: false, edit: false, write: false },
        editor: { view: true, edit: true, write: false },
      },
    } as unknown as Schema;

    const findByIds = vi.fn().mockResolvedValue({
      success: true,
      data: [
        { _id: "1", title: "Mine Published", createdBy: "u1", status: "publish" },
        { _id: "2", title: "Mine Draft", createdBy: "u1", status: "draft" },
        { _id: "3", title: "Other User Published", createdBy: "u2", status: "publish" },
      ],
    });

    const ctx = {
      _dbAdapter: { crud: { findByIds } } as unknown as IDBAdapter,
      schemaOf: async () => ownedSchema,
      getCollectionName: (id: string) => `collection_${id}`,
    };

    // Matrix-denied role gets empty without even hitting DB
    const deniedRes = await executeFindByIds(ctx, "posts", ["1", "2", "3"], {
      user: { _id: "u1", role: "denied_role" } as never,
      roles: [],
    });
    expect(deniedRes.data).toEqual([]);
    expect(findByIds).not.toHaveBeenCalled();

    // Non-privileged owner gets ONLY their own published row (drops foreign owner & draft)
    const ownerRes = await executeFindByIds(ctx, "posts", ["1", "2", "3"], {
      user: { _id: "u1", role: "editor" } as never,
      roles: [],
    });
    expect(ownerRes.data).toHaveLength(1);
    expect((ownerRes.data[0] as { _id: string })._id).toBe("1");
  });
});

// ─── 7. Automations set_field / agentic_task & log redaction ──────────────

describe("7. Automations protected fields & log redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.contentStoreSchemas.clear();
    mocks.dbAdapter = {
      crud: { update: vi.fn().mockResolvedValue({ success: true }) },
      system: {
        preferences: {
          set: vi.fn().mockResolvedValue({ success: true }),
          get: vi.fn().mockResolvedValue({ success: true, data: [] }),
        },
      },
    };
  });

  it("rejects protected system fields in set_field and agentic_task", async () => {
    const svc = new AutomationService();

    for (const field of [
      "_id",
      "tenantId",
      "status",
      "isDeleted",
      "createdBy",
      "updatedBy",
      "_scheduled",
      "_scheduledBy",
    ]) {
      const flow = {
        id: "f1",
        name: "Bad Set Field",
        tenantId: "t1",
        operations: [{ id: "op1", type: "set_field", config: { field, value: "pwned" } }],
      } as never;

      const log = await svc.executeFlow(flow, {
        event: "entry:update",
        tenantId: "t1",
        entryId: "e1",
        collection: "posts",
        timestamp: "2026-01-01T00:00:00.000Z",
      } as never);

      expect(log.status).toBe("failure");
      expect(log.operationResults[0]?.error).toMatch(/protected system field/i);
    }

    const agenticFlow = {
      id: "f2",
      name: "Bad Agentic Task",
      tenantId: "t1",
      operations: [
        {
          id: "op2",
          type: "agentic_task",
          config: { taskType: "summarize", prompt: "hi", targetField: "status" },
        },
      ],
    } as never;

    const agenticLog = await svc.executeFlow(agenticFlow, {
      event: "entry:update",
      tenantId: "t1",
      entryId: "e1",
      collection: "posts",
      timestamp: "2026-01-01T00:00:00.000Z",
    } as never);

    expect(agenticLog.status).toBe("failure");
    expect(agenticLog.operationResults[0]?.error).toMatch(/protected system field/i);
    expect(
      (mocks.dbAdapter.crud as { update: ReturnType<typeof vi.fn> }).update,
    ).not.toHaveBeenCalled();
  });

  it("redacts sensitive keys and schema omit:true fields in execution log triggerPayload", async () => {
    mocks.contentStoreSchemas.set("posts", {
      _id: "posts",
      name: "posts",
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "privateNotes",
          name: "privateNotes",
          type: "text",
          permissions: { omit: true },
        } as never,
      ],
    });

    const svc = new AutomationService();
    const flow = {
      id: "f3",
      name: "Log Flow",
      tenantId: "t1",
      operations: [{ id: "op1", type: "log", config: { message: "ok" } }],
    } as never;

    const log = await svc.executeFlow(flow, {
      event: "entry:update",
      tenantId: "t1",
      entryId: "e1",
      collection: "posts",
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        title: "Visible",
        password: "super-secret-password",
        apiKey: "sk-live-123",
        privateNotes: "OMIT_ME",
      },
    } as never);

    const loggedData = (log.triggerPayload as { data: Record<string, unknown> }).data;
    expect(loggedData.title).toBe("Visible");
    expect(loggedData.password).toBe("[REDACTED]");
    expect(loggedData.apiKey).toBe("[REDACTED]");
    expect(loggedData.privateNotes).toBe("[REDACTED]");
  });
});

// ─── 8. Drafts rollback, scheduled publish RBAC, reorder RBAC ─────────────

describe("8. Drafts rollback redaction, scheduled publish RBAC & reorder RBAC", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("DraftsNamespace.rollbackDraft redacts omit:true fields before saving draft", async () => {
    const schema: Schema = {
      _id: "posts",
      name: "posts",
      fields: [
        { db_fieldName: "title", name: "title", type: "text" } as never,
        {
          db_fieldName: "secretField",
          name: "secretField",
          type: "text",
          omit: true,
        } as never,
      ],
    };

    const upsertDraft = vi.fn().mockResolvedValue({ success: true, data: { _id: "d1" } });
    const adapter = {
      content: {
        revisions: {
          get: vi.fn().mockResolvedValue({
            success: true,
            data: { version: 1, data: { title: "Old Title", secretField: "SECRET_VAL" } },
          }),
          getHistory: vi.fn().mockResolvedValue({ success: true, data: { items: [] } }),
        },
        drafts: {
          getLatestForContent: vi.fn().mockResolvedValue({ success: true, data: null }),
          upsertDraft,
        },
      },
    } as unknown as IDBAdapter;

    const collections = {
      getSchema: vi.fn().mockResolvedValue(schema),
      assertEntryWriteAccess: vi.fn().mockResolvedValue(undefined),
    } as never;

    const drafts = new DraftsNamespace(adapter, collections);
    await drafts.rollbackDraft("posts", "entry-1", 1, {
      tenantId: "t1" as never,
      user: { _id: "u1", role: "editor", isAdmin: false } as never,
    });

    expect(upsertDraft).toHaveBeenCalledTimes(1);
    const savedData = upsertDraft.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(savedData.title).toBe("Old Title");
    expect(savedData.secretField).toBeUndefined();
  });

  it("scheduledPublishHandler skips locked users and users lacking content:publish", async () => {
    const nodeUpdate = vi.fn().mockResolvedValue({ success: true });
    const pastTs = Date.now() - 10_000;

    mocks.dbAdapter = {
      isConnected: () => true,
      content: {
        nodes: {
          getStructure: vi.fn().mockResolvedValue({
            success: true,
            data: [
              {
                _id: "n-locked",
                name: "Locked Post",
                path: "/posts/locked",
                tenantId: "t1",
                collectionDef: { _id: "posts", name: "posts" },
                data: { _scheduled: pastTs, _scheduledBy: "u-locked" },
              },
              {
                _id: "n-noperm",
                name: "NoPerm Post",
                path: "/posts/noperm",
                tenantId: "t1",
                collectionDef: { _id: "posts", name: "posts" },
                data: { _scheduled: pastTs, _scheduledBy: "u-noperm" },
              },
            ],
          }),
          update: nodeUpdate,
        },
      },
      auth: {
        getUserById: vi.fn().mockImplementation(async (id: string) => {
          if (id === "u-locked") {
            return {
              success: true,
              data: { _id: "u-locked", role: "admin", isAdmin: true, blocked: true },
            };
          }
          return {
            success: true,
            data: { _id: "u-noperm", role: "contributor", isAdmin: false, blocked: false },
          };
        }),
        getAllRoles: vi
          .fn()
          .mockResolvedValue([
            { _id: "contributor", name: "contributor", permissions: ["content:read"] },
          ]),
      },
    };

    await scheduledPublishHandler({}, {} as never);

    expect(nodeUpdate).not.toHaveBeenCalled();
  });

  it("handleCollectionReorder enforces RBAC and rejects prototype pollution & non-finite numbers", async () => {
    const cms = {} as never;

    // 1. Non-admin without config:collectionbuilder → 403
    const forbiddenEvent = {
      request: new Request("http://localhost/api/collections/reorder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ order: { posts: 0 } }),
      }),
      url: new URL("http://localhost/api/collections/reorder"),
      locals: {
        user: { _id: "u1", role: "editor", isAdmin: false },
        roles: [{ _id: "editor", name: "editor", permissions: ["content:read"] }],
      },
    } as never;

    await expect(
      handleCollectionsRoutes(forbiddenEvent, cms, "t1" as never, ["collections", "reorder"]),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Admin with __proto__ key → 400
    const protoEvent = {
      request: new Request("http://localhost/api/collections/reorder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"order":{"__proto__":1,"posts":0}}',
      }),
      url: new URL("http://localhost/api/collections/reorder"),
      locals: {
        user: { _id: "admin-1", role: "admin", isAdmin: true },
        roles: [],
      },
    } as never;

    await expect(
      handleCollectionsRoutes(protoEvent, cms, "t1" as never, ["collections", "reorder"]),
    ).rejects.toMatchObject({ status: 400 });

    // 3. Admin with non-finite number (null/string) → 400
    const badNumEvent = {
      request: new Request("http://localhost/api/collections/reorder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ order: { posts: "not-a-number" } }),
      }),
      url: new URL("http://localhost/api/collections/reorder"),
      locals: {
        user: { _id: "admin-1", role: "admin", isAdmin: true },
        roles: [],
      },
    } as never;

    await expect(
      handleCollectionsRoutes(badNumEvent, cms, "t1" as never, ["collections", "reorder"]),
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.setCollectionOrder).not.toHaveBeenCalled();
  });
});
