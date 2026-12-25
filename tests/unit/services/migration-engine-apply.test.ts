/**
 * @file tests/unit/services/migration-engine-apply.test.ts
 * @description Behavioural tests for MigrationEngine.applyMigration metadata
 * persistence (content_nodes collectionDef sync), lifecycle event emission with
 * tenant scoping, and verifyMigration postcondition verification.
 *
 * Features:
 * - persistMigrationSchemaMetadata: missing API, empty name, path lookup,
 *   name lookup fallback, upsert fallback, failure propagation
 * - global vs tenant scope options (systemScope vs tenantId)
 * - migration.applied / migration.failed / migration.verified events carry the
 *   caller's tenant (or "global" when omitted)
 * - verifyMigration passes and fails with per-change details
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MigrationPlan } from "@src/services/core/migration-engine";
import { MigrationEngine } from "@src/services/core/migration-engine";
import type { Schema } from "@src/content/types";

const h = vi.hoisted(() => {
  const emit = vi.fn();
  const state: { adapter: unknown } = { adapter: null };
  const withMigrationLock = vi.fn(
    async (
      _adapter: unknown,
      _dbType: string,
      migrateFn: () => Promise<void>,
    ): Promise<boolean> => {
      try {
        await migrateFn();
        return true;
      } catch {
        return false;
      }
    },
  );
  return { emit, state, withMigrationLock };
});

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return h.state.adapter;
  },
  getDb: () => h.state.adapter,
  getAuth: () => (h.state.adapter as { auth?: unknown } | null)?.auth ?? null,
  isDbConnected: () => Boolean(h.state.adapter),
  getDbInitPromise: () => Promise.resolve(),
  getPrivateEnv: () => ({}),
  loadPrivateConfig: async () => ({}),
}));

vi.mock("@src/databases/migration-lock", () => ({
  withMigrationLock: h.withMigrationLock,
}));

vi.mock("@src/services/background/automation/event-bus", () => ({
  eventBus: { emit: h.emit },
  default: { emit: h.emit },
}));

function makePlan(overrides: Partial<MigrationPlan> = {}): MigrationPlan {
  return {
    planId: "plan-1",
    collectionId: "articles",
    changes: [
      {
        type: "field_added",
        collectionId: "articles",
        fieldName: "subtitle",
        severity: "info",
        message: "added",
      },
    ],
    risk: "safe",
    requiresConfirmation: false,
    impact: { documentsAffected: 0, dataLossPotential: false },
    preconditions: [],
    postconditions: [],
    requiresMigration: true,
    ...overrides,
  };
}

function makeSchema(overrides: Partial<Schema> = {}): Schema {
  return {
    _id: "articles",
    name: "Articles",
    fields: [],
    ...overrides,
  };
}

function makeHarness(schema: Schema = makeSchema()) {
  const nodes = {
    getStructure: vi.fn(),
    bulkUpdate: vi.fn(),
    upsertContentStructureNode: vi.fn(),
  };
  const crud = {
    findMany: vi.fn(async (_collection: string, filter: Record<string, unknown>) => {
      if (typeof filter?.migrationId === "string") {
        return {
          success: true,
          data: [{ _id: "ledger-row-1", migrationId: filter.migrationId }],
        };
      }
      return { success: true, data: [] };
    }),
    insert: vi.fn(async () => ({ success: true, data: { _id: "ledger-row-1" } })),
    update: vi.fn(async () => ({ success: true })),
    count: vi.fn(async () => ({ success: true, data: 3 })),
  };
  const collection = {
    updateModel: vi.fn(async () => ({ success: true })),
    getSchema: vi.fn(async () => ({ success: true, data: schema })),
  };
  const adapter: {
    type: string;
    crud: typeof crud;
    collection: typeof collection;
    content?: { nodes: typeof nodes };
  } = { type: "sqlite", crud, collection, content: { nodes } };
  return { adapter, nodes, crud, collection, schema };
}

describe("MigrationEngine.applyMigration — schema metadata persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.adapter = null;
  });

  it("updates an existing content node found by path and emits migration.applied for the tenant", async () => {
    const schema = makeSchema();
    const { adapter, nodes, collection } = makeHarness(schema);
    h.state.adapter = adapter;
    const existing = {
      _id: "node-existing",
      path: "/collection/articles",
      name: "Old Articles",
      icon: "bi:old",
      order: 3,
      tenantId: "tenant-existing",
      translations: [{ languageTag: "de", translationName: "Artikel" }],
      source: "database",
      createdAt: "2020-01-01T00:00:00.000Z",
    };
    nodes.getStructure.mockResolvedValueOnce({ success: true, data: [existing] });
    nodes.bulkUpdate.mockResolvedValueOnce({ success: true, data: [] });

    const result = await MigrationEngine.applyMigration(makePlan(), schema, {
      tenantId: "tenant-1",
    });

    expect(result.success).toBe(true);
    expect(result.message).toContain("applied successfully");
    expect(collection.updateModel).toHaveBeenCalledWith(schema);
    expect(nodes.getStructure).toHaveBeenCalledTimes(1);
    expect(nodes.getStructure).toHaveBeenCalledWith("flat", {
      filter: { path: "/collection/articles" },
      tenantId: "tenant-1",
    });
    expect(nodes.bulkUpdate).toHaveBeenCalledTimes(1);
    const [updates, scopeOptions] = nodes.bulkUpdate.mock.calls[0] as [
      Array<{ path: string; id: string; changes: Record<string, unknown> }>,
      Record<string, unknown>,
    ];
    expect(scopeOptions).toEqual({ tenantId: "tenant-1" });
    expect(updates).toHaveLength(1);
    expect(updates[0].path).toBe("/collection/articles");
    expect(updates[0].id).toBe("articles");
    expect(updates[0].changes).toEqual(
      expect.objectContaining({
        _id: "articles",
        path: "/collection/articles",
        name: "Articles",
        icon: "bi:old",
        nodeType: "collection",
        tenantId: "tenant-existing",
        order: 3,
        translations: existing.translations,
        source: "database",
        createdAt: existing.createdAt,
        updatedAt: expect.any(String),
      }),
    );
    expect(updates[0].changes.collectionDef).toEqual({ ...schema, _id: "articles" });
    expect(nodes.upsertContentStructureNode).not.toHaveBeenCalled();

    expect(h.emit).toHaveBeenCalledWith(
      "migration.applied",
      expect.objectContaining({
        tenantId: "tenant-1",
        data: expect.objectContaining({
          collectionId: "articles",
          planId: "plan-1",
          migrationId: result.migrationId,
          version: 1,
          status: "applied",
        }),
      }),
    );
  });

  it("falls back to a name lookup when the path query misses", async () => {
    const schema = makeSchema({ icon: "bi:new", order: 5 });
    const { adapter, nodes } = makeHarness(schema);
    h.state.adapter = adapter;
    nodes.getStructure.mockResolvedValueOnce({ success: true, data: [] }).mockResolvedValueOnce({
      success: true,
      data: [{ _id: "node-by-name", path: "/legacy/path", name: "Articles" }],
    });
    nodes.bulkUpdate.mockResolvedValueOnce({ success: true, data: [] });

    const result = await MigrationEngine.applyMigration(makePlan(), schema);

    expect(result.success).toBe(true);
    expect(nodes.getStructure).toHaveBeenCalledTimes(2);
    expect(nodes.getStructure.mock.calls[0]).toEqual([
      "flat",
      { filter: { path: "/collection/articles" }, systemScope: expect.any(Object) },
    ]);
    expect(nodes.getStructure.mock.calls[1]).toEqual([
      "flat",
      {
        filter: { nodeType: "collection", name: "Articles" },
        systemScope: expect.any(Object),
      },
    ]);
    expect(nodes.bulkUpdate).toHaveBeenCalledTimes(1);
    const [updates, scopeOptions] = nodes.bulkUpdate.mock.calls[0] as [
      Array<{ changes: Record<string, unknown> }>,
      { systemScope: Record<string, unknown> },
    ];
    expect(scopeOptions.systemScope).toEqual(
      expect.objectContaining({ kind: "system", reason: "migration" }),
    );
    expect(updates[0].changes).toEqual(
      expect.objectContaining({
        icon: "bi:new",
        order: 5,
        source: "api",
        translations: [],
      }),
    );
    expect(nodes.upsertContentStructureNode).not.toHaveBeenCalled();
    expect(h.emit).toHaveBeenCalledWith(
      "migration.applied",
      expect.objectContaining({ tenantId: "global" }),
    );
  });

  it("upserts a new content node with defaults when no existing node matches", async () => {
    const schema = makeSchema({
      _id: "guides",
      name: "Guides",
      icon: undefined,
      order: undefined,
      translations: [{ languageTag: "en", translationName: "Guides" }],
    });
    const { adapter, nodes } = makeHarness(schema);
    h.state.adapter = adapter;
    nodes.getStructure
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValueOnce({ success: true, data: [] });
    nodes.upsertContentStructureNode.mockResolvedValueOnce({
      success: true,
      data: { _id: "guides" },
    });

    const result = await MigrationEngine.applyMigration(
      makePlan({ collectionId: "guides" }),
      schema,
      { tenantId: "global" },
    );

    expect(result.success).toBe(true);
    expect(nodes.bulkUpdate).not.toHaveBeenCalled();
    expect(nodes.upsertContentStructureNode).toHaveBeenCalledTimes(1);
    const [node, scopeOptions] = nodes.upsertContentStructureNode.mock.calls[0] as [
      Record<string, unknown>,
      { tenantId?: string; systemScope?: Record<string, unknown> },
    ];
    expect(scopeOptions.tenantId).toBeUndefined();
    expect(scopeOptions.systemScope).toEqual(
      expect.objectContaining({ kind: "system", reason: "migration" }),
    );
    expect(node).toEqual(
      expect.objectContaining({
        _id: "guides",
        path: "/collection/guides",
        name: "Guides",
        icon: "bi:file",
        nodeType: "collection",
        order: 999,
        source: "api",
        translations: schema.translations,
        updatedAt: expect.any(String),
        createdAt: expect.any(String),
      }),
    );
    expect(node.createdAt).toBe(node.updatedAt);
    expect(node.tenantId).toBeUndefined();
  });

  it("returns early when the content node API is unavailable", async () => {
    const { adapter, collection } = makeHarness();
    delete adapter.content;
    h.state.adapter = adapter;

    const result = await MigrationEngine.applyMigration(makePlan(), makeSchema());

    expect(result.success).toBe(true);
    expect(collection.updateModel).toHaveBeenCalledTimes(1);
    expect(h.emit).toHaveBeenCalledWith(
      "migration.applied",
      expect.objectContaining({ tenantId: "global" }),
    );
  });

  it("returns early when the schema has no collection name or id", async () => {
    const nameless: Schema = { fields: [] };
    const { adapter, nodes, collection } = makeHarness(nameless);
    h.state.adapter = adapter;

    const result = await MigrationEngine.applyMigration(makePlan(), nameless);

    expect(result.success).toBe(true);
    expect(collection.updateModel).toHaveBeenCalledWith(nameless);
    expect(nodes.getStructure).not.toHaveBeenCalled();
    expect(nodes.bulkUpdate).not.toHaveBeenCalled();
    expect(nodes.upsertContentStructureNode).not.toHaveBeenCalled();
  });

  it("propagates a metadata persistence failure and emits migration.failed with the tenant", async () => {
    const schema = makeSchema();
    const { adapter, nodes, crud } = makeHarness(schema);
    h.state.adapter = adapter;
    nodes.getStructure
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValueOnce({ success: true, data: [] });
    nodes.upsertContentStructureNode.mockResolvedValueOnce({
      success: false,
      message: "disk full",
    });

    const result = await MigrationEngine.applyMigration(makePlan(), schema, {
      tenantId: "tenant-9",
    });

    expect(result.success).toBe(false);
    expect(result.migrationId).toBeDefined();
    expect(h.emit).toHaveBeenCalledWith(
      "migration.failed",
      expect.objectContaining({
        tenantId: "tenant-9",
        data: expect.objectContaining({
          collectionId: "articles",
          planId: "plan-1",
          status: "failed",
          error: 'Failed to persist migrated schema metadata for "Articles": disk full',
        }),
      }),
    );
    expect(crud.update).toHaveBeenCalledWith(
      "migration_ledger",
      "ledger-row-1",
      expect.objectContaining({
        status: "failed",
        errorMessage: 'Failed to persist migrated schema metadata for "Articles": disk full',
      }),
    );
  });
});

describe("MigrationEngine.verifyMigration — lifecycle events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.adapter = null;
  });

  it("emits migration.verified with the caller tenant when verification passes", async () => {
    const schema = makeSchema({
      fields: [{ db_fieldName: "title", widget: { Name: "Input" } }],
    });
    const { adapter, collection, crud } = makeHarness(schema);
    collection.getSchema.mockResolvedValueOnce({ success: true, data: schema });
    crud.count.mockResolvedValueOnce({ success: true, data: 4 });
    h.state.adapter = adapter;

    const result = await MigrationEngine.verifyMigration(schema, makePlan({ changes: [] }), {
      tenantId: "tenant-2",
    });

    expect(result.passed).toBe(true);
    expect(result.details).toEqual([]);
    expect(result.dataCorruptionDetected).toBe(false);
    expect(h.emit).toHaveBeenCalledWith(
      "migration.verified",
      expect.objectContaining({
        tenantId: "tenant-2",
        data: expect.objectContaining({
          collectionId: "articles",
          planId: "plan-1",
          status: "verified",
          details: [],
        }),
      }),
    );
  });

  it("emits migration.verified with the global fallback when verification fails", async () => {
    const codeSchema = makeSchema({
      fields: [{ db_fieldName: "subtitle", widget: { Name: "Input" } }],
    });
    const { adapter, collection } = makeHarness(codeSchema);
    collection.getSchema.mockResolvedValueOnce({
      success: true,
      data: makeSchema({ fields: [] }),
    });
    h.state.adapter = adapter;

    const result = await MigrationEngine.verifyMigration(codeSchema, makePlan());

    expect(result.passed).toBe(false);
    expect(result.details).toHaveLength(1);
    expect(result.details[0]).toEqual(
      expect.objectContaining({ fieldName: "subtitle", changeType: "field_added", actual: false }),
    );
    expect(h.emit).toHaveBeenCalledWith(
      "migration.verified",
      expect.objectContaining({
        tenantId: "global",
        data: expect.objectContaining({ status: "verification_failed" }),
      }),
    );
  });
});
