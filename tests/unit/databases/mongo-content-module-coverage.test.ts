/**
 * @file tests/unit/databases/mongo-content-module-coverage.test.ts
 * @description Coverage for the MongoDB content module draft/node/revision
 * operations that forward `BaseQueryOptions` and tenant-scoped filters through
 * the real `MongoCrudMethods` layer over fake Mongoose models.
 *
 * Features:
 * - Fake model boundary only; real MongoContentModule + MongoCrudMethods run
 * - Drafts create/createMany/publish/restore/delete forward options
 * - Node reorder/delete/deleteMany and revision CRUD/cleanup execute their tenant gates
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BaseQueryOptions,
  ContentDraft,
  ContentRevision,
  DatabaseId,
  EntityCreate,
} from "@src/databases/db-interface";
import { MongoContentModule } from "@src/databases/mongodb/content-module";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";

beforeEach(() => {
  resetSafeQueryCache();
});

interface QueryChain {
  sort: () => QueryChain;
  limit: () => QueryChain;
  skip: () => QueryChain;
  select: () => QueryChain;
  lean: () => QueryChain;
  exec: () => Promise<unknown[]>;
}

function makeQueryChain(rows: unknown[]): QueryChain {
  const chain: QueryChain = {
    sort: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    skip: vi.fn(() => chain),
    select: vi.fn(() => chain),
    lean: vi.fn(() => chain),
    exec: vi.fn(async () => rows),
  };
  return chain;
}

function makeContentHarness() {
  const draftsFindOne = vi.fn((_query: unknown) => ({
    lean: () => ({ exec: async () => ({ _id: "d1", isDeleted: true }) }),
  }));
  const draftsFindOneAndUpdate = vi.fn((_query: unknown, _update: unknown, _options?: unknown) => ({
    exec: async () => ({ _id: "d1", isDeleted: false }),
  }));
  const draftsCollection = {
    insertOne: vi.fn(async () => ({ acknowledged: true })),
    findOne: vi.fn(async () => ({ _id: "d1", isDeleted: true })),
    updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
  };
  const draftsModel = {
    modelName: "content_drafts",
    collection: draftsCollection,
    bulkWrite: vi.fn(async () => ({ insertedCount: 1 })),
    updateMany: vi.fn(async () => ({ modifiedCount: 1 })),
    findOne: draftsFindOne,
    findOneAndUpdate: draftsFindOneAndUpdate,
    schema: { paths: {}, indexes: () => [] },
  };

  const reorderStructure = vi.fn(async () => ({ success: true as const, data: undefined }));
  const nodesCollection = {
    deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
    deleteMany: vi.fn(async () => ({ deletedCount: 2 })),
  };
  const nodesModel = {
    modelName: "system_content_structure",
    collection: nodesCollection,
    reorderStructure,
    schema: { paths: {}, indexes: () => [] },
  };

  const historyChain = makeQueryChain([{ _id: { toString: () => "r-keep" } }]);
  const revisionsCollection = {
    insertOne: vi.fn(async () => ({ acknowledged: true })),
    findOne: vi.fn(async () => ({ _id: "r1", contentId: "c1", version: 1 })),
    updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
    deleteMany: vi.fn(async () => ({ deletedCount: 3 })),
  };
  const revisionsFindOne = vi.fn((_query: unknown) => ({
    lean: () => ({ exec: async () => ({ _id: "r1", isDeleted: true }) }),
  }));
  const revisionsFindOneAndUpdate = vi.fn(
    (_query: unknown, _update: unknown, _options?: unknown) => ({
      exec: async () => ({ _id: "r1", isDeleted: false }),
    }),
  );
  const revisionsFind = vi.fn((_query: unknown) => historyChain);
  const revisionsModel = {
    modelName: "content_revisions",
    collection: revisionsCollection,
    find: revisionsFind,
    findOne: revisionsFindOne,
    findOneAndUpdate: revisionsFindOneAndUpdate,
    schema: { paths: {}, indexes: () => [] },
  };

  const models: Record<string, unknown> = {
    system_content_structure: nodesModel,
    content_drafts: draftsModel,
    content_revisions: revisionsModel,
  };
  const adapter = {
    _getOrCreateModel: vi.fn((name: string) => models[name]),
    mapQuery: vi.fn((query: unknown) => query),
  };
  const module = new MongoContentModule(adapter as never);
  return {
    module,
    draftsModel,
    draftsCollection,
    draftsFindOne,
    draftsFindOneAndUpdate,
    nodesModel,
    nodesCollection,
    reorderStructure,
    revisionsModel,
    revisionsCollection,
    revisionsFind,
    revisionsFindOne,
    revisionsFindOneAndUpdate,
    historyChain,
  };
}

const tenantScope = { tenantId: "tenant-a" as DatabaseId } as BaseQueryOptions;

describe("MongoContentModule draft operations", () => {
  it("forwards options through drafts.create and drafts.createMany", async () => {
    const { module, draftsCollection, draftsModel } = makeContentHarness();
    const draft = {
      contentId: "c1",
      data: { title: "draft" },
      status: "draft",
    } as unknown as EntityCreate<ContentDraft>;

    const created = await module.drafts.create(draft, tenantScope);
    expect(created.success).toBe(true);
    expect(draftsCollection.insertOne).toHaveBeenCalledTimes(1);

    const many = await module.drafts.createMany([draft, draft], tenantScope);
    expect(many.success).toBe(true);
    expect(draftsModel.bulkWrite).toHaveBeenCalledTimes(1);
  });

  it("publishes through publishMany (including the empty-draft short circuit)", async () => {
    const { module, draftsModel } = makeContentHarness();

    const empty = await module.drafts.publishMany([], tenantScope);
    expect(empty).toEqual({ success: true, data: { publishedCount: 0 } });
    expect(draftsModel.updateMany).not.toHaveBeenCalled();

    const published = await module.drafts.publish("d1" as DatabaseId, tenantScope);
    expect(published.success).toBe(true);
    if (!published.success) throw new Error(published.message);
    expect(published.data).toBeUndefined();
    expect(draftsModel.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ _id: { $in: ["d1"] }, tenantId: "tenant-a" }),
      { $set: { status: "archived" } },
    );
  });

  it("restores and deletes drafts through the repo with forwarded options", async () => {
    const { module, draftsFindOne, draftsFindOneAndUpdate, draftsCollection } =
      makeContentHarness();

    const restored = await module.drafts.restore("d1" as DatabaseId, tenantScope);
    expect(restored.success).toBe(true);
    expect(draftsFindOne).toHaveBeenCalledTimes(1);
    expect(draftsFindOneAndUpdate).toHaveBeenCalledTimes(1);

    const deleted = await module.drafts.delete("d1" as DatabaseId, tenantScope);
    expect(deleted.success).toBe(true);
    expect(draftsCollection.findOne).toHaveBeenCalledTimes(1);
    expect(draftsCollection.updateOne).toHaveBeenCalledTimes(1);
  });
});

describe("MongoContentModule node operations", () => {
  it("reorders structure, deletes a node, and deletes many nodes", async () => {
    const { module, reorderStructure, nodesCollection } = makeContentHarness();
    const items = [{ id: "n1", parentId: null, order: 0, path: "/posts" }];

    const reordered = await module.nodes.reorderStructure(items, tenantScope);
    expect(reordered.success).toBe(true);
    expect(reorderStructure).toHaveBeenCalledWith(items, tenantScope);

    const deleted = await module.nodes.delete("/posts/hello", tenantScope);
    expect(deleted.success).toBe(true);
    expect(nodesCollection.deleteOne).toHaveBeenCalledTimes(1);

    const deletedMany = await module.nodes.deleteMany(["/posts/a", "/posts/b"], tenantScope);
    expect(deletedMany.success).toBe(true);
    if (!deletedMany.success) throw new Error(deletedMany.message);
    expect(deletedMany.data.deletedCount).toBe(2);
    expect(nodesCollection.deleteMany).toHaveBeenCalledTimes(1);
  });
});

describe("MongoContentModule revision operations", () => {
  it("creates and fetches a revision with options", async () => {
    const { module, revisionsCollection, revisionsFind } = makeContentHarness();
    const revision = {
      contentId: "c1",
      version: 1,
      data: { title: "v1" },
    } as unknown as ContentRevision;

    const created = await module.revisions.create(revision, tenantScope);
    expect(created.success).toBe(true);
    expect(revisionsCollection.insertOne).toHaveBeenCalledTimes(1);

    const fetched = await module.revisions.get("c1" as DatabaseId, 1, tenantScope);
    expect(fetched.success).toBe(true);
    if (!fetched.success) throw new Error(fetched.message);
    expect(fetched.data?._id).toBe("r1");
    expect(revisionsFind).not.toHaveBeenCalled();
  });

  it("restores, deletes, and bulk-deletes revisions with options", async () => {
    const { module, revisionsFindOne, revisionsFindOneAndUpdate, revisionsCollection } =
      makeContentHarness();

    const restored = await module.revisions.restore("r1" as DatabaseId, tenantScope);
    expect(restored.success).toBe(true);
    expect(revisionsFindOne).toHaveBeenCalledTimes(1);
    expect(revisionsFindOneAndUpdate).toHaveBeenCalledTimes(1);

    const deleted = await module.revisions.delete("r1" as DatabaseId, tenantScope);
    expect(deleted.success).toBe(true);
    expect(revisionsCollection.findOne).toHaveBeenCalledTimes(1);
    expect(revisionsCollection.updateOne).toHaveBeenCalledTimes(1);

    const deletedMany = await module.revisions.deleteMany(
      ["r1", "r2"] as DatabaseId[],
      tenantScope,
    );
    expect(deletedMany.success).toBe(true);
    if (!deletedMany.success) throw new Error(deletedMany.message);
    expect(deletedMany.data.deletedCount).toBe(3);
    expect(revisionsCollection.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("cleans up old revisions via a tenant-scoped filter and permanent delete", async () => {
    const { module, revisionsFind, revisionsCollection } = makeContentHarness();

    const res = await module.revisions.cleanup("c1" as DatabaseId, 5, tenantScope);

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.deletedCount).toBe(3);
    expect(revisionsFind).toHaveBeenCalledWith(
      expect.objectContaining({ contentId: "c1", tenantId: "tenant-a" }),
    );
    const deleteArgs = revisionsCollection.deleteMany.mock.calls[0] as unknown[];
    expect(deleteArgs[0]).toMatchObject({
      contentId: "c1",
      tenantId: "tenant-a",
      _id: { $nin: ["r-keep"] },
    });
  });
});
