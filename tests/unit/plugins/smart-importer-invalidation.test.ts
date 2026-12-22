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
import { createMockDB } from "./helpers/smart-importer-mock-db";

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
