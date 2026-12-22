/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer-media.test.ts
 * @description Media mirroring end-to-end: featured-image attachment + embedded
 * `<img>` rewrite, tenant-scoped persistence, and media counts in the result.
 * Only the network/storage boundaries are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SNCEntry, SNCEnvelope } from "@plugins/smart-importer/types";

const h = vi.hoisted(() => {
  const PNG_BYTES = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    ),
    (c) => c.charCodeAt(0),
  );
  return {
    PNG_BYTES,
    persistMock: vi.fn(),
    safeFetchMock: vi.fn(),
  };
});

vi.mock("@src/utils/egress-guard", () => ({
  validateEgressUrl: vi.fn().mockResolvedValue(new URL("https://example.com/")),
  safeFetch: h.safeFetchMock,
}));

vi.mock("@src/utils/media/slim-sniffer.server", () => ({
  resolveRemoteAssetMime: vi.fn().mockReturnValue("image/png"),
}));

vi.mock("@plugins/smart-importer/utils/migrated-media.server", () => ({
  persistMigratedAsset: h.persistMock,
}));

// ============================================================================
// Fixtures
// ============================================================================

const WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/">
<channel>
  <item>
    <title>Hero Image</title>
    <wp:post_id>101</wp:post_id>
    <wp:post_type>attachment</wp:post_type>
    <wp:attachment_url>https://example.com/hero.jpg</wp:attachment_url>
  </item>
  <item>
    <title>Featured Post</title>
    <wp:post_id>11</wp:post_id>
    <wp:post_name>featured-post</wp:post_name>
    <wp:status>publish</wp:status>
    <wp:post_type>post</wp:post_type>
    <content:encoded><![CDATA[<p>Body <img src="https://example.com/inline.jpg" alt="inline" /></p>]]></content:encoded>
    <wp:postmeta>
      <wp:meta_key>_thumbnail_id</wp:meta_key>
      <wp:meta_value>101</wp:meta_value>
    </wp:postmeta>
  </item>
</channel>
</rss>`;

// ============================================================================
// In-memory CRUD adapter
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

// ============================================================================
// Tests
// ============================================================================

describe("smart-importer media mirroring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.safeFetchMock.mockResolvedValue({
      success: true,
      status: 200,
      body: "",
      bodyBytes: h.PNG_BYTES,
      headers: { "content-type": "image/png" },
      error: null,
    });
    let counter = 0;
    h.persistMock.mockImplementation(async (_db: unknown, params: { filename: string }) => {
      counter += 1;
      return { id: `media-${counter}`, url: `/files/migrated/${params.filename}` };
    });
  });

  it("mirrors the featured image, rewrites embedded <img>, and reports counts", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");

    const envelope = parseWordPressWXR(WXR, "txn_media");
    expect(envelope).not.toBeNull();
    const entry = envelope!.entries.find((e: SNCEntry) => e.slug === "featured-post");
    expect(entry?.assetsToMirror).toHaveLength(1);

    const db = createMockDB();
    const result = await executeUCPIngestion(db, envelope!, [], "posts", {
      importMedia: true,
      overwrite: false,
      batchSize: 100,
      useBulk: true,
      enrol: async () => undefined,
      resolveTargetSchema: () => null,
      tenantId: "t1",
    });

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.media).toEqual({ mirrored: 2, failed: 0 });

    const stored = await db.crud.findMany("posts", {});
    const docs = stored.data as Doc[];
    const post = docs.find((doc) => doc.slug === "featured-post");
    expect(post).toBeDefined();

    // Featured image is the mirrored hero asset id, not an embedded body image.
    expect(post!.featuredImage).toBe("media-1");
    // Embedded <img> src is rewritten to the local media URL.
    expect(String(post!.content)).toContain('src="/files/migrated/inline.jpg"');

    // Tenant-scoped persistence.
    const tenantCall = h.persistMock.mock.calls.find(
      (call) => (call[1] as { filename?: string }).filename === "hero.jpg",
    );
    expect(tenantCall).toBeDefined();
    expect(tenantCall![1]).toMatchObject({ tenantId: "t1", altText: "Hero Image" });
  });

  it("does not fail the entry import when a media download fails", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");

    h.safeFetchMock.mockResolvedValue({
      success: false,
      status: 502,
      body: "",
      bodyBytes: undefined,
      headers: {},
      error: "blocked",
    });

    const envelope = parseWordPressWXR(WXR, "txn_media_fail");
    const db = createMockDB();
    const result = await executeUCPIngestion(db, envelope!, [], "posts", {
      importMedia: true,
      overwrite: false,
      batchSize: 100,
      useBulk: true,
      enrol: async () => undefined,
      resolveTargetSchema: () => null,
      tenantId: "t1",
    });

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    // The entry still lands; every media asset is recorded as a failure.
    expect(result.media).toEqual({ mirrored: 0, failed: 2 });
  });

  it("does not attempt embedded-image mirroring when an entry has no content", async () => {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");

    const entry: SNCEntry = {
      externalId: "plain-1",
      title: "Plain Post",
      slug: "plain-post",
      status: "draft",
      taxonomies: { vocabularies: [], terms: {} },
      rawCustomFields: {},
      assetsToMirror: [],
    };
    const envelope: SNCEnvelope = {
      sourcePlatform: "wordpress",
      version: "WXR 1.2",
      transactionToken: "txn_media_empty",
      entries: [entry],
    };

    const db = createMockDB();
    const result = await executeUCPIngestion(db, envelope, [], "posts", {
      importMedia: true,
      overwrite: false,
      batchSize: 100,
      useBulk: true,
      enrol: async () => undefined,
      resolveTargetSchema: () => null,
      tenantId: "t1",
    });

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.media).toEqual({ mirrored: 0, failed: 0 });
    expect(h.persistMock).not.toHaveBeenCalled();
  });
});
