/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer-wxr.test.ts
 * @description WordPress WXR import regressions — mapped taxonomy terms must land
 * on the target payload, and a truncated export must fail instead of importing a
 * partial prefix (PREVIEW-MIG-09).
 */

import { describe, it, expect } from "vitest";

// ============================================================================
// Fixtures
// ============================================================================

/** Two items: one post carrying a category + tag, one bare page. */
const FULL_WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/">
<channel>
  <wp:category><wp:cat_name>Technology</wp:cat_name><wp:category_nicename>technology</wp:category_nicename></wp:category>
  <wp:tag><wp:tag_slug>tutorial</wp:tag_slug><wp:tag_name>Tutorial</wp:tag_name></wp:tag>
  <item>
    <title>Hello World</title>
    <wp:post_id>1</wp:post_id>
    <wp:post_name>hello-world</wp:post_name>
    <wp:status>publish</wp:status>
    <wp:post_type>post</wp:post_type>
    <wp:post_date>2024-01-01 12:00:00</wp:post_date>
    <content:encoded><![CDATA[<p>Welcome to the first post.</p>]]></content:encoded>
    <excerpt:encoded><![CDATA[A short excerpt.]]></excerpt:encoded>
    <dc:creator>admin</dc:creator>
    <category domain="category" nicename="technology">Technology</category>
    <category domain="post_tag" nicename="tutorial">Tutorial</category>
  </item>
  <item>
    <title>About Us</title>
    <wp:post_id>2</wp:post_id>
    <wp:post_name>about-us</wp:post_name>
    <wp:status>publish</wp:status>
    <wp:post_type>page</wp:post_type>
    <wp:post_date>2024-02-01 10:00:00</wp:post_date>
    <content:encoded><![CDATA[<p>About our company.</p>]]></content:encoded>
  </item>
</channel>
</rss>`;

/** Same export cut off before the channel/rss close tags. */
const TRUNCATED_WXR = FULL_WXR.slice(0, FULL_WXR.lastIndexOf("</channel>"));

/** Root elements are closed, but the single `<item>` never closes. */
const UNCLOSED_ITEM_WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
  <item><title>Broken</title><wp:post_id>9</wp:post_id><wp:post_type>post</wp:post_type>
</channel>
</rss>`;

// ============================================================================
// In-memory CRUD adapter
// ============================================================================

type StoredRecord = Record<string, unknown>;

interface CrudResult {
  success: boolean;
  data: StoredRecord | StoredRecord[] | null;
}

function createMockDB() {
  const collections = new Map<string, Map<string, StoredRecord>>();
  let nextId = 0;

  const table = (name: string): Map<string, StoredRecord> => {
    let existing = collections.get(name);
    if (!existing) {
      existing = new Map<string, StoredRecord>();
      collections.set(name, existing);
    }
    return existing;
  };

  const matches = (doc: StoredRecord, query: Record<string, unknown>): boolean =>
    Object.entries(query).every(([key, value]) => doc[key] === value);

  return {
    crud: {
      findOne: async (collection: string, query: Record<string, unknown>): Promise<CrudResult> => {
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) return { success: true, data: doc };
        }
        return { success: true, data: null };
      },
      findMany: async (collection: string, query: Record<string, unknown>): Promise<CrudResult> => {
        const rows: StoredRecord[] = [];
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) rows.push(doc);
        }
        return { success: true, data: rows };
      },
      insert: async (collection: string, data: StoredRecord): Promise<CrudResult> => {
        const id = String(data._id ?? data._externalId ?? `mock_${++nextId}`);
        const doc: StoredRecord = { _id: id, ...data };
        table(collection).set(id, doc);
        return { success: true, data: doc };
      },
      update: async (collection: string, id: string, data: StoredRecord): Promise<CrudResult> => {
        const existing = table(collection).get(id);
        if (!existing) return { success: false, data: null };
        const next: StoredRecord = { ...existing, ...data, _id: id };
        table(collection).set(id, next);
        return { success: true, data: next };
      },
      deleteMany: async (): Promise<CrudResult> => ({ success: true, data: [] }),
    },
  };
}

const INVALID_WXR_PATTERN = /Invalid or incomplete WXR file/;

// ============================================================================
// Taxonomy extraction
// ============================================================================

describe("WordPress WXR taxonomy extraction", () => {
  it("extracts categories and tags into entry.taxonomies.terms", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");

    const envelope = parseWordPressWXR(FULL_WXR, "txn_wxr_taxonomy");
    expect(envelope).not.toBeNull();

    const post = envelope!.entries.find((entry) => entry.slug === "hello-world");
    expect(post).toBeDefined();
    expect(post!.taxonomies.terms.categories).toEqual(["Technology"]);
    expect(post!.taxonomies.terms.tags).toEqual(["Tutorial"]);
    expect(post!.taxonomies.vocabularies).toEqual(expect.arrayContaining(["categories", "tags"]));
  });
});

// ============================================================================
// Mapped taxonomy terms reach the target payload
// ============================================================================

describe("WordPress WXR taxonomy mapping", () => {
  it("writes mapped categories and tags to the target fields as string arrays", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const { executeUCPIngestion, wizardMappingsToFieldMappings } =
      await import("@plugins/smart-importer/index.server");

    const envelope = parseWordPressWXR(FULL_WXR, "txn_wxr_map");
    const mappings = wizardMappingsToFieldMappings([
      { source: "category", target: "categories", confidence: 85, type: "taxonomy" },
      { source: "post_tag", target: "tags", confidence: 85, type: "taxonomy" },
    ]);

    const db = createMockDB();
    const result = await executeUCPIngestion(db, envelope!, mappings, "posts", {
      importMedia: false,
      overwrite: false,
      batchSize: 50,
      enrol: async () => undefined,
    });

    expect(result.imported).toBe(2);

    const stored = await db.crud.findMany("posts", {});
    const docs = stored.data as StoredRecord[];
    const post = docs.find((doc) => doc.slug === "hello-world");
    expect(post).toBeDefined();
    expect(post!.categories).toEqual(["Technology"]);
    expect(post!.tags).toEqual(["Tutorial"]);

    // Existing behaviour stays intact: rich text is preserved and the
    // draft-by-default airgap still wins over the source status.
    expect(String(post!.content)).toContain("Welcome to the first post.");
    expect(post!.status).toBe("draft");
  });

  it("does not invent taxonomy values when no mapping targets them", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const { executeUCPIngestion, wizardMappingsToFieldMappings } =
      await import("@plugins/smart-importer/index.server");

    const envelope = parseWordPressWXR(FULL_WXR, "txn_wxr_unmapped");
    const mappings = wizardMappingsToFieldMappings([
      { source: "post_title", target: "headline", confidence: 95, type: "text" },
    ]);

    const db = createMockDB();
    await executeUCPIngestion(db, envelope!, mappings, "posts", {
      importMedia: false,
      overwrite: false,
      batchSize: 50,
      enrol: async () => undefined,
    });

    const stored = await db.crud.findMany("posts", {});
    const docs = stored.data as StoredRecord[];
    const post = docs.find((doc) => doc.slug === "hello-world");
    expect(post).toBeDefined();
    expect(post!.headline).toBe("Hello World");
    expect(post!.categories).toBeUndefined();
    expect(post!.tags).toBeUndefined();
  });
});

// ============================================================================
// Truncated / invalid WXR
// ============================================================================

describe("WordPress WXR truncated-file detection", () => {
  it("rejects an export cut off before </channel></rss>", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    expect(() => parseWordPressWXR(TRUNCATED_WXR, "txn_wxr_truncated")).toThrow(
      INVALID_WXR_PATTERN,
    );
  });

  it("rejects a file with <item> markup but zero parsed items", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    expect(() => parseWordPressWXR(UNCLOSED_ITEM_WXR, "txn_wxr_unclosed_item")).toThrow(
      INVALID_WXR_PATTERN,
    );
  });

  it("rejects input that is not a WXR document at all", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    expect(() => parseWordPressWXR("this is not xml", "txn_wxr_garbage")).toThrow(
      INVALID_WXR_PATTERN,
    );
  });
});

// ============================================================================
// Regression — a complete export still parses
// ============================================================================

describe("WordPress WXR full-file regression", () => {
  it("parses every entry from a complete export", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");

    const envelope = parseWordPressWXR(FULL_WXR, "txn_wxr_regression");
    expect(envelope).not.toBeNull();
    expect(envelope!.entries).toHaveLength(2);
    expect(envelope!.entries.map((entry) => entry.title)).toEqual(["Hello World", "About Us"]);
    expect(envelope!.entries[0].content).toContain("Welcome to the first post.");
    // No `wp:post_date_gmt` in the fixture, so the raw `wp:post_date` is kept.
    expect(envelope!.entries[0].createdAt).toBe("2024-01-01 12:00:00");
  });
});
