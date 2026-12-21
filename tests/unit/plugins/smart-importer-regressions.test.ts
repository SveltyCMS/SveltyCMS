/**
 * @file tests/unit/plugins/smart-importer-regressions.test.ts
 * @description Regression tests for the functional-audit findings:
 * - imported WordPress/JSON rich text runs through the same HTML allowlist
 * - WordPress dates use the GMT value and are read as UTC
 * - re-import uses the CRUD adapter's `update` surface (not a missing updateOne)
 * - malformed CSV rows are rejected and reported for the dry run
 */

import { describe, expect, it } from "vitest";
import { parseWordPressWXR } from "@src/plugins/smart-importer/parsers/wordpress";
import { parseDrupalCSV } from "@src/plugins/smart-importer/parsers/drupal";
import { parseJSONDatabase, parseSpreadsheet } from "@src/plugins/smart-importer/parsers/universal";
import { executeUCPIngestion } from "@src/plugins/smart-importer/index.server";
import { writeImportedEntry } from "@src/plugins/smart-importer/import-lifecycle";
import { detectCsv } from "@src/plugins/smart-importer/csv-detect";

function createMockDB() {
  const collections: Record<string, Array<Record<string, unknown>>> = {};
  let counter = 0;

  const db = {
    crud: {
      insert: async (collection: string, data: Record<string, unknown>) => {
        const doc = { _id: `${collection}_${++counter}`, ...data };
        (collections[collection] ??= []).push(doc);
        return { success: true, data: doc };
      },
      findOne: async (collection: string, query: Record<string, unknown>) => {
        const rows = collections[collection] ?? [];
        const match = rows.find((row) =>
          Object.entries(query).every(([key, value]) => row[key] === value),
        );
        return { success: true, data: match ?? null };
      },
      findMany: async (collection: string) => ({
        success: true,
        data: collections[collection] ?? [],
      }),
      // Real adapter surface: update(collection, id, data, options)
      update: async (collection: string, id: string, data: Record<string, unknown>) => {
        const rows = collections[collection] ?? [];
        const index = rows.findIndex((row) => row._id === id);
        if (index === -1) return { success: false, error: "not found" };
        rows[index] = { ...rows[index], ...data, _id: id };
        return { success: true, data: rows[index] };
      },
      deleteMany: async (collection: string, query: Record<string, unknown>) => {
        const rows = collections[collection] ?? [];
        collections[collection] = rows.filter(
          (row) => !Object.entries(query).every(([key, value]) => row[key] === value),
        );
        return {
          success: true,
          data: { deletedCount: rows.length - collections[collection].length },
        };
      },
    },
    rows: (collection: string) => collections[collection] ?? [],
  };
  return db;
}

const WP_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <item>
    <title>Dangerous</title>
    <wp:post_id>101</wp:post_id>
    <wp:post_name>dangerous</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>publish</wp:status>
    <wp:post_date>2020-01-02 03:04:05</wp:post_date>
    <wp:post_date_gmt>2020-01-02 01:04:05</wp:post_date_gmt>
    <wp:post_modified>2020-01-03 03:04:05</wp:post_modified>
    <wp:post_modified_gmt>2020-01-03 01:04:05</wp:post_modified_gmt>
    <content:encoded><![CDATA[<p>Safe</p><script>alert(1)</script><img src="x" onerror="alert(2)">]]></content:encoded>
  </item>
</channel>
</rss>`;

const WXR_STATUS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <item>
    <title>Published summer</title>
    <wp:post_id>201</wp:post_id>
    <wp:post_name>published-summer</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>publish</wp:status>
    <wp:post_date>2026-06-08 11:00:00</wp:post_date>
    <wp:post_date_gmt>2026-06-08 07:00:00</wp:post_date_gmt>
  </item>
  <item>
    <title>Draft summer</title>
    <wp:post_id>202</wp:post_id>
    <wp:post_name>draft-summer</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>draft</wp:status>
    <wp:post_date>2026-06-08 11:00:00</wp:post_date>
    <wp:post_date_gmt>0000-00-00 00:00:00</wp:post_date_gmt>
  </item>
  <item>
    <title>Pending summer</title>
    <wp:post_id>203</wp:post_id>
    <wp:post_name>pending-summer</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>pending</wp:status>
    <wp:post_date>2026-06-08 11:00:00</wp:post_date>
    <wp:post_date_gmt>0000-00-00 00:00:00</wp:post_date_gmt>
  </item>
  <item>
    <title>Published winter</title>
    <wp:post_id>204</wp:post_id>
    <wp:post_name>published-winter</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>publish</wp:status>
    <wp:post_date>2026-01-15 11:00:00</wp:post_date>
    <wp:post_date_gmt>2026-01-15 10:00:00</wp:post_date_gmt>
  </item>
  <item>
    <title>Draft winter</title>
    <wp:post_id>205</wp:post_id>
    <wp:post_name>draft-winter</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>draft</wp:status>
    <wp:post_date>2026-01-15 11:00:00</wp:post_date>
    <wp:post_date_gmt>0000-00-00 00:00:00</wp:post_date_gmt>
  </item>
</channel>
</rss>`;

describe("Smart Importer regressions", () => {
  const ingestOptions = {
    importMedia: false,
    overwrite: false,
    batchSize: 100,
    enrol: async () => undefined,
  };

  it("imports WordPress dates from the GMT field as UTC", () => {
    const envelope = parseWordPressWXR(WP_FIXTURE, "txn");
    expect(envelope?.entries[0]?.createdAt).toBe("2020-01-02T01:04:05Z");
    expect(envelope?.entries[0]?.updatedAt).toBe("2020-01-03T01:04:05Z");
  });

  it("keeps the source status of imported entries and leaves the draft airgap opt-in", async () => {
    const envelope = parseWordPressWXR(WXR_STATUS_FIXTURE, "txn");
    expect(envelope).not.toBeNull();
    expect(envelope!.entries.map((entry) => entry.status)).toEqual([
      "published",
      "draft",
      "pending",
      "published",
      "draft",
    ]);

    const db = createMockDB();
    await executeUCPIngestion(db as never, envelope!, [], "posts", ingestOptions);
    expect(db.rows("posts").map((row) => row.status)).toEqual([
      "publish",
      "draft",
      "draft",
      "publish",
      "draft",
    ]);

    const airgap = createMockDB();
    await executeUCPIngestion(airgap as never, envelope!, [], "posts", {
      ...ingestOptions,
      preserveStatus: false,
    });
    expect(airgap.rows("posts").map((row) => row.status)).toEqual([
      "draft",
      "draft",
      "draft",
      "draft",
      "draft",
    ]);
  });

  it("converts draft wall-clock dates with the site offset learned from stamped items", () => {
    const envelope = parseWordPressWXR(WXR_STATUS_FIXTURE, "txn");
    expect(envelope).not.toBeNull();

    // June: the site was UTC+4; January: UTC+1. Drafts carry no GMT stamp and
    // used to be read verbatim as UTC, moving them by the site offset.
    expect(envelope!.entries.map((entry) => entry.createdAt)).toEqual([
      "2026-06-08T07:00:00Z",
      "2026-06-08T07:00:00Z",
      "2026-06-08T07:00:00Z",
      "2026-01-15T10:00:00Z",
      "2026-01-15T10:00:00Z",
    ]);
  });

  it("sanitizes WordPress rich text through the shared HTML allowlist", async () => {
    const db = createMockDB();
    const envelope = parseWordPressWXR(WP_FIXTURE, "txn");
    expect(envelope).not.toBeNull();

    await executeUCPIngestion(db as never, envelope!, [], "posts", ingestOptions);

    const stored = db.rows("posts")[0] as Record<string, unknown>;
    const content = String(stored.content ?? "");
    expect(content).toContain("<p>Safe</p>");
    expect(content).not.toContain("<script");
    expect(content).not.toContain("onerror");
  });

  it("sanitizes generic JSON rich text through the shared HTML allowlist", async () => {
    const db = createMockDB();
    const envelope = parseJSONDatabase(
      JSON.stringify([
        {
          title: "Dangerous JSON",
          slug: "dangerous-json",
          content: '<p>Safe</p><script>alert(1)</script><img src="x" onerror="alert(2)">',
        },
      ]),
      "txn",
      "json",
    );
    expect(envelope).not.toBeNull();

    await executeUCPIngestion(db as never, envelope!, [], "posts", ingestOptions);

    const stored = db.rows("posts")[0] as Record<string, unknown>;
    const content = String(stored.content ?? "");
    expect(content).toContain("<p>Safe</p>");
    expect(content).not.toContain("<script");
    expect(content).not.toContain("onerror");
  });

  it("uses crud.update on re-import (real adapter surface)", async () => {
    const db = createMockDB();
    const first = await writeImportedEntry(
      db as never,
      "posts",
      { externalId: "wp-1" },
      { _externalId: "wp-1", title: "First" },
      { enrol: async () => undefined },
    );
    expect(first.action).toBe("inserted");

    const second = await writeImportedEntry(
      db as never,
      "posts",
      { externalId: "wp-1" },
      { _externalId: "wp-1", title: "Second" },
      { enrol: async () => undefined },
    );

    expect(second.action).toBe("updated");
    expect(db.rows("posts")).toHaveLength(1);
    expect(db.rows("posts")[0]?.title).toBe("Second");
  });

  it("derives stable CSV external ids across separate import runs", () => {
    const csv = "title,slug,body\nAlpha,alpha,<p>a</p>\nBeta,beta,<p>b</p>";
    const first = parseSpreadsheet(csv, "txn-run-one");
    const second = parseSpreadsheet(csv, "txn-run-two");
    expect(first?.entries.map((entry) => entry.externalId)).toEqual(
      second?.entries.map((entry) => entry.externalId),
    );
    expect(new Set(first?.entries.map((entry) => entry.externalId)).size).toBe(2);
  });

  it("uses a deterministic WXR fallback id when post_id and guid are absent", () => {
    const wxr =
      '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><item><title>No Id</title><wp:post_name>no-id</wp:post_name><wp:post_type>post</wp:post_type><wp:status>publish</wp:status></item></channel></rss>';
    const first = parseWordPressWXR(wxr, "txn-one");
    const second = parseWordPressWXR(wxr, "txn-two");
    expect(first?.entries[0]?.externalId).toBe(second?.entries[0]?.externalId);
    expect(first?.entries[0]?.externalId).toMatch(/^wp_/);
  });

  it("uses a deterministic Drupal CSV fallback id when the row has no id column", () => {
    const csv = "title,path\nHello,/hello\nWorld,/world";
    const first = parseDrupalCSV(csv, "txn-one");
    const second = parseDrupalCSV(csv, "txn-two");
    expect(first?.entries.map((entry) => entry.externalId)).toEqual(
      second?.entries.map((entry) => entry.externalId),
    );
    expect(first?.entries[0]?.externalId).toMatch(/^drupal_/);
  });

  it("flags malformed CSV rows instead of importing them as garbage", () => {
    const csv = 'title,body\nGood,<p>ok</p>\n"Broken,row\n';
    const envelope = parseSpreadsheet(csv, "txn");

    expect(envelope).not.toBeNull();
    expect(envelope!.entries).toHaveLength(1);
    expect(envelope!.importReport).toMatchObject({
      totalRows: 2,
      acceptedRows: 1,
      rejectedRows: 1,
    });
    expect(envelope!.importReport?.errors[0]?.row).toBe(3);

    // The upload step counts the same valid rows the dry run will import.
    expect(detectCsv(csv)?.estimatedCount).toBe(1);
  });
});
