/**
 * @file tests/unit/databases/mongo-collection-index-provisioning.test.ts
 * @description Regression test: dynamic collection index creation is awaited by
 * `createModel` (no fire-and-forget) and surfaces failures.
 *
 * ### Features:
 * - createModel awaits createIndex for every generated index
 * - index creation failure rejects createModel with a clear error
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("mongoose", () => {
  class Schema {
    static Types = { Mixed: {}, ObjectId: class ObjectId {} };
    statics: Record<string, unknown> = {};
    index = vi.fn();
    constructor(_definition?: unknown, _options?: unknown) {}
  }
  const mongooseStub = {
    Schema,
    Types: { ObjectId: class ObjectId {} },
    model: vi.fn(),
    models: {},
    connection: { models: {} },
  };
  return { default: mongooseStub, ...mongooseStub };
});

vi.mock("@src/databases/mongodb/mongodb-cache-utils", () => ({
  CacheCategory: { SCHEMA: "schema" },
  invalidateCollectionCache: vi.fn().mockResolvedValue(undefined),
  invalidateCategoryCache: vi.fn().mockResolvedValue(undefined),
  withCache: async (_key: string, fn: () => Promise<unknown>) => fn(),
}));

import { MongoCollectionModule } from "@src/databases/mongodb/collection-module";

function makeModule(createIndex: ReturnType<typeof vi.fn>) {
  const model = {
    collection: { name: "collection_posts", createIndex },
    findOne: vi.fn(),
    aggregate: vi.fn(),
  };
  const connection = {
    readyState: 1,
    models: {} as Record<string, unknown>,
    model: vi.fn((name: string) => {
      connection.models[name] = model;
      return model;
    }),
    db: { collection: vi.fn() },
  };
  const adapter = { connection, crud: {} };
  const module = new MongoCollectionModule(adapter as never);
  return { module, model, connection };
}

describe("MongoCollectionModule dynamic index provisioning", () => {
  it("awaits createIndex calls before createModel resolves", async () => {
    const createIndex = vi.fn().mockResolvedValue("ok");
    const { module } = makeModule(createIndex);

    await module.createModel({ _id: "posts", name: "posts", fields: [] } as never);

    expect(createIndex).toHaveBeenCalled();
    expect(createIndex.mock.calls.length).toBeGreaterThanOrEqual(17);
  });

  it("rejects createModel when index creation fails (no silent fire-and-forget)", async () => {
    const createIndex = vi.fn().mockRejectedValue(new Error("index build denied"));
    const { module } = makeModule(createIndex);

    await expect(
      module.createModel({ _id: "posts", name: "posts", fields: [] } as never),
    ).rejects.toThrow(/Failed to create .* index\(es\) for posts/);
  });

  it("rejects index provisioning when the connection is not ready", async () => {
    const createIndex = vi.fn().mockResolvedValue("ok");
    const { module, connection } = makeModule(createIndex);

    // Prime the cached methods while the connection is ready, then simulate a
    // drop. Calling createModel with readyState=0 on a cold module first would
    // spend 5 s in `_getMethods()`'s 50 × 100 ms readiness poll before reaching
    // the guard under test.
    await (module as unknown as { _getMethods: () => Promise<unknown> })._getMethods();
    connection.readyState = 0;

    await expect(
      module.createModel({ _id: "posts", name: "posts", fields: [] } as never),
    ).rejects.toThrow(/MongoDB connection is not ready/);
    expect(createIndex).not.toHaveBeenCalled();
  });

  it("reports a closed client while creating indexes", async () => {
    const closedError = Object.assign(new Error("client was closed"), {
      name: "MongoClientClosedError",
    });
    const createIndex = vi.fn().mockRejectedValue(closedError);
    const { module } = makeModule(createIndex);

    await expect(
      module.createModel({ _id: "posts", name: "posts", fields: [] } as never),
    ).rejects.toThrow(/connection closed while creating/);
  });

  it("tolerates indexes that already exist (code 85)", async () => {
    const existsError = Object.assign(new Error("index already exists"), { code: 85 });
    const createIndex = vi.fn().mockRejectedValue(existsError);
    const { module } = makeModule(createIndex);

    await expect(
      module.createModel({ _id: "posts", name: "posts", fields: [] } as never),
    ).resolves.toBeUndefined();
    expect(createIndex).toHaveBeenCalled();
  });
});
