/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer-invalidation.test.ts
 * @description Raw-CRUD imports bypass the SDK post-write path, so imported rows
 * stayed hidden behind the collection-list SWR cache (~1 min). Prove the ingestion
 * pipeline invalidates the tenant-scoped collection cache on both the bulk-insert
 * and the single-insert paths.
 */

import { describe, it, expect, vi } from "vitest";
import type { SNCEntry, SNCEnvelope } from "@plugins/smart-importer/types";

// ============================================================================
// In-memory CRUD adapter (matches ImportLifecycleDb + bulkInsert expectations)
// ============================================================================

type Doc = Record<string, unknown>;

function createMockDB() {
  const collections = new Map<string, Map<string, Doc>>();
  let nextId = 0;

  const table = (name: string): Map<string, Doc> => {
    let existing = collections.get(name);
    if (!existing) {
      existing = new Map<string, Doc>();
      collections.set(name, existing);
    }
    return existing;
  };

  const matches = (doc: Doc, query: Record<string, unknown>): boolean =>
    Object.entries(query).every(([key, value]) => doc[key] === value);

  return {
    type: "mock",
    crud: {
      findOne: async (collection: string, query: Record<string, unknown>) => {
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) return { success: true, data: doc };
        }
        return { success: true, data: null };
      },
      findMany: async (collection: string, query: Record<string, unknown> = {}) => {
        const rows: Doc[] = [];
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) rows.push(doc);
        }
        return { success: true, data: rows };
      },
      insert: async (collection: string, data: Doc) => {
        const id = String(data._id ?? data._externalId ?? `mock_${++nextId}`);
        const doc: Doc = { _id: id, ...data };
        table(collection).set(id, doc);
        return { success: true, data: doc };
      },
      update: async (collection: string, id: string, data: Doc) => {
        const existing = table(collection).get(id);
        if (!existing) return { success: false, data: null };
        const next: Doc = { ...existing, ...data, _id: id };
        table(collection).set(id, next);
        return { success: true, data: next };
      },
      deleteMany: async () => ({ success: true, data: [] }),
    },
  };
}

function makeEntry(externalId: string, title: string): SNCEntry {
  return {
    externalId,
    title,
    slug: externalId,
    status: "draft",
    taxonomies: { vocabularies: [], terms: {} },
    rawCustomFields: {},
    assetsToMirror: [],
  };
}

function makeEnvelope(entries: SNCEntry[], token: string): SNCEnvelope {
  return {
    sourcePlatform: "wordpress",
    version: "WXR 1.2",
    transactionToken: token,
    entries,
  };
}

async function runIngestion(
  entries: SNCEntry[],
  options: Record<string, unknown>,
  invalidate: (collectionId: string, tenantId: string | null | undefined) => void | Promise<void>,
) {
  const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");
  const db = createMockDB();
  const result = await executeUCPIngestion(
    db,
    makeEnvelope(entries, "txn_invalidate"),
    [],
    "posts",
    {
      importMedia: false,
      overwrite: false,
      batchSize: 100,
      useBulk: true,
      enrol: async () => undefined,
      resolveTargetSchema: () => null,
      invalidateCollectionCache: invalidate,
      ...options,
    },
  );
  return { db, result };
}

// ============================================================================
// Tests
// ============================================================================

describe("smart-importer collection-cache invalidation", () => {
  it("invalidates the tenant-scoped cache on the bulk-insert path", async () => {
    const invalidate = vi.fn(
      async (_collectionId: string, _tenantId: string | null | undefined) => undefined,
    );
    const entries = Array.from({ length: 12 }, (_, i) => makeEntry(`wp-${i}`, `Post ${i}`));

    const { result } = await runIngestion(
      entries,
      { replaceExisting: false, tenantId: "t1" },
      invalidate,
    );

    expect(result.success).toBe(true);
    expect(result.imported).toBe(12);
    expect(invalidate).toHaveBeenCalledWith("posts", "t1");
  });

  it("invalidates the tenant-scoped cache on the single-insert path", async () => {
    const invalidate = vi.fn(
      async (_collectionId: string, _tenantId: string | null | undefined) => undefined,
    );
    const entries = [makeEntry("wp-a", "Post A"), makeEntry("wp-b", "Post B")];

    const { result } = await runIngestion(
      entries,
      // replaceExisting (default) forces the per-entry write path.
      { tenantId: "t1" },
      invalidate,
    );

    expect(result.success).toBe(true);
    expect(result.imported).toBe(2);
    expect(invalidate).toHaveBeenCalledWith("posts", "t1");
  });
});
