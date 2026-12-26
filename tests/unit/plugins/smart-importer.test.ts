/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer.test.ts
 * @description Smart Importer v2.1 tests — 30+ parser, AI, and plugin tests,
 * plus advanced features, CLI parsing, completion summary, JSON detection,
 * schema-aware normalisation, regressions, and WordPress WXR parsing.
 */
import { describe, it, expect } from "vitest";
import type { Schema } from "@src/content/types";
import { parseCLIArgs } from "@plugins/smart-importer/cli";
import { describeImportCompletion } from "@src/plugins/smart-importer/ui/migration-form-actions";
import { detectJsonFormat } from "@src/plugins/smart-importer/json-detect";
import {
  extractSchemaFieldMeta,
  isRichtextWidget,
  normalizePayloadForSchema,
} from "@plugins/smart-importer/schema-aware";
import { parseWordPressWXR } from "@src/plugins/smart-importer/parsers/wordpress";
import { parseDrupalCSV } from "@src/plugins/smart-importer/parsers/drupal";
import { parseJSONDatabase, parseSpreadsheet } from "@src/plugins/smart-importer/parsers/universal";
import { executeUCPIngestion } from "@src/plugins/smart-importer/index.server";
import { detectCsv } from "@src/plugins/smart-importer/csv-detect";
import { createMockDB, type SmartImporterMockRow } from "./helpers/smart-importer-mock-db";

describe("WordPress WXR Parser", () => {
  it("rejects malformed JSON with an actionable message (PREVIEW-MIG-16)", async () => {
    const { parseJSONDatabase } = await import("@plugins/smart-importer/parsers/universal");
    expect(() => parseJSONDatabase("{ not json", "t1", "json")).toThrow(
      "Invalid or incomplete JSON file",
    );
    expect(parseJSONDatabase('[{"_id":"1","title":"A"}]', "t1", "json")?.entries).toHaveLength(1);
  });
  it("parses WXR with posts, categories, tags, media", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const wxr =
      '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"><channel><wp:category><wp:cat_name>Tech</wp:cat_name><wp:category_nicename>tech</wp:category_nicename></wp:category><wp:tag><wp:tag_slug>news</wp:tag_slug><wp:tag_name>News</wp:tag_name></wp:tag><item><title>Hello World</title><wp:post_id>1</wp:post_id><wp:post_name>hello-world</wp:post_name><wp:status>publish</wp:status><wp:post_type>post</wp:post_type><wp:post_date>2024-01-01 00:00:00</wp:post_date><content:encoded><![CDATA[<p>Content here</p>]]></content:encoded><excerpt:encoded><![CDATA[Excerpt here]]></excerpt:encoded><dc:creator>admin</dc:creator><category domain="category" nicename="tech">Tech</category><category domain="post_tag" nicename="news">News</category><wp:postmeta><wp:meta_key>custom_field</wp:meta_key><wp:meta_value>custom value</wp:meta_value></wp:postmeta></item></channel></rss>';
    const e = parseWordPressWXR(wxr, "t1");
    expect(e!.entries[0].title).toBe("Hello World");
    expect(e!.entries[0].taxonomies.terms.categories).toContain("Tech");
    expect(e!.entries[0].taxonomies.terms.tags).toContain("News");
  });
  it("maps page hierarchy", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const wxr =
      '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><item><title>C</title><wp:post_id>2</wp:post_id><wp:post_type>page</wp:post_type><wp:post_parent>1</wp:post_parent><wp:menu_order>3</wp:menu_order><wp:status>publish</wp:status></item></channel></rss>';
    expect(parseWordPressWXR(wxr, "t2")!.entries[0].parentExternalId).toBe("1");
  });
  it("extracts comments", async () => {
    const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");
    const wxr =
      '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><item><title>P</title><wp:post_id>1</wp:post_id><wp:post_type>post</wp:post_type><wp:status>publish</wp:status><wp:comment><wp:comment_id>1</wp:comment_id><wp:comment_author>Jane</wp:comment_author><wp:comment_content>Nice</wp:comment_content><wp:comment_approved>1</wp:comment_approved></wp:comment></item></channel></rss>';
    const comments = parseWordPressWXR(wxr, "t3")!.entries[0].rawCustomFields._comments as any[];
    expect(comments[0].author).toBe("Jane");
  });
});

describe("Drupal JSON:API Parser", () => {
  it("parses with taxonomy resolution", async () => {
    const { parseDrupalJSONAPI } = await import("@plugins/smart-importer/parsers/drupal");
    const json = JSON.stringify({
      data: [
        {
          type: "node--article",
          id: "u1",
          attributes: {
            title: "Drupal",
            status: true,
            body: { value: "<p>B</p>" },
            langcode: "en",
            created: "2024-01-01T00:00:00Z",
            changed: "2024-06-01T00:00:00Z",
          },
          relationships: {
            field_tags: { data: [{ type: "taxonomy_term--tags", id: "t1" }] },
            field_image: { data: { type: "media--image", id: "i1" } },
          },
        },
      ],
      included: [
        { type: "taxonomy_term--tags", id: "t1", attributes: { name: "Tech" } },
        {
          type: "file--file",
          id: "i1",
          attributes: { uri: { url: "https://x.com/i.jpg" }, alt: "T" },
        },
      ],
    });
    const e = parseDrupalJSONAPI(json, "t1")!;
    expect(e.entries[0].title).toBe("Drupal");
    expect(e.entries[0].taxonomies.terms.tags).toContain("Tech");
    expect(e.entries[0].assetsToMirror[0].externalUrl).toBe("https://x.com/i.jpg");
  });
});

describe("Headless CMS Parsers", () => {
  it("Contentful", async () => {
    const { parseContentfulExport } = await import("@plugins/smart-importer/parsers/headless");
    const j = JSON.stringify({
      entries: [
        {
          sys: { id: "a", publishedAt: "2024-01-01" },
          fields: { title: { "en-US": "CF" } },
        },
      ],
      assets: [],
    });
    expect(parseContentfulExport(j, "t")!.entries[0].title).toBe("CF");
  });
  it("Sanity", async () => {
    const { parseSanityExport } = await import("@plugins/smart-importer/parsers/headless");
    expect(
      parseSanityExport(JSON.stringify({ _id: "d1", _type: "post", title: "S" }) + "\n", "t")!
        .entries[0].title,
    ).toBe("S");
  });
  it("Strapi", async () => {
    const { parseStrapiExport } = await import("@plugins/smart-importer/parsers/headless");
    const j = JSON.stringify({
      data: [{ id: 1, attributes: { title: "SP", publishedAt: "2024-01-01" } }],
    });
    expect(parseStrapiExport(j, "t")!.entries[0].status).toBe("published");
  });
  it("Directus", async () => {
    const { parseDirectusExport } = await import("@plugins/smart-importer/parsers/headless");
    expect(
      parseDirectusExport(
        JSON.stringify({
          data: [{ id: "d", title: "DI", status: "published" }],
        }),
        "t",
      )!.entries[0].title,
    ).toBe("DI");
  });
  it("Payload", async () => {
    const { parsePayloadExport } = await import("@plugins/smart-importer/parsers/headless");
    expect(
      parsePayloadExport(JSON.stringify({ docs: [{ id: "p", title: "PD", slug: "pd" }] }), "t")!
        .entries[0].title,
    ).toBe("PD");
  });
  it("Storyblok", async () => {
    const { parseStoryblokExport } = await import("@plugins/smart-importer/parsers/headless");
    const j = JSON.stringify({
      stories: [
        {
          uuid: "s",
          name: "Home",
          full_slug: "home",
          published: true,
          content: {},
        },
      ],
    });
    expect(parseStoryblokExport(j, "t")!.entries[0].title).toBe("Home");
  });
  it("Prismic", async () => {
    const { parsePrismicExport } = await import("@plugins/smart-importer/parsers/headless");
    const j = JSON.stringify({
      results: [
        {
          id: "p",
          uid: "my",
          lang: "en-us",
          data: { title: [{ type: "h1", text: "PR" }] },
        },
      ],
    });
    expect(parsePrismicExport(j, "t")!.entries[0].languageCode).toBe("en-us");
  });
});

describe("E-Commerce Parsers", () => {
  it("WooCommerce REST JSON maps sku, sale price, and nested variants", async () => {
    const { parseWooCommerceExport } = await import("@plugins/smart-importer/parsers/ecommerce");
    const j = JSON.stringify({
      products: [
        {
          id: 10,
          name: "Tee",
          slug: "tee",
          status: "publish",
          sku: "TEE",
          regular_price: "30",
          sale_price: "25",
          stock_quantity: 3,
          variations: [
            {
              id: 11,
              sku: "TEE-S",
              price: "25",
              stock_quantity: 2,
              attributes: [{ name: "Size", option: "S" }],
            },
          ],
        },
      ],
    });
    const env = parseWooCommerceExport(j, "t")!;
    expect(env.sourcePlatform).toBe("woocommerce");
    expect(env.entries).toHaveLength(1);
    expect(env.entries[0].ecommerce?.sku).toBe("TEE");
    expect(env.entries[0].ecommerce?.price).toBe(25);
    expect(env.entries[0].ecommerce?.compareAtPrice).toBe(30);
    expect(env.entries[0].ecommerce?.variants).toHaveLength(1);
    expect(env.entries[0].ecommerce?.variants[0].sku).toBe("TEE-S");
  });

  it("WooCommerce WXR nests product_variation under parent", async () => {
    const { parseWooCommerceExport } = await import("@plugins/smart-importer/parsers/ecommerce");
    const xml = `<?xml version="1.0"?><rss><channel>
<item><title>Hoodie</title><wp:post_id>1</wp:post_id><wp:post_type><![CDATA[product]]></wp:post_type><wp:status><![CDATA[publish]]></wp:status><wp:post_name><![CDATA[hoodie]]></wp:post_name>
<wp:postmeta><wp:meta_key><![CDATA[_sku]]></wp:meta_key><wp:meta_value><![CDATA[HOOD]]></wp:meta_value></wp:postmeta>
<wp:postmeta><wp:meta_key><![CDATA[_regular_price]]></wp:meta_key><wp:meta_value><![CDATA[40]]></wp:meta_value></wp:postmeta>
</item>
<item><title>Hoodie - Blue</title><wp:post_id>2</wp:post_id><wp:post_type><![CDATA[product_variation]]></wp:post_type><wp:post_parent>1</wp:post_parent>
<wp:postmeta><wp:meta_key><![CDATA[_sku]]></wp:meta_key><wp:meta_value><![CDATA[HOOD-BL]]></wp:meta_value></wp:postmeta>
<wp:postmeta><wp:meta_key><![CDATA[_price]]></wp:meta_key><wp:meta_value><![CDATA[42]]></wp:meta_value></wp:postmeta>
<wp:postmeta><wp:meta_key><![CDATA[_stock]]></wp:meta_key><wp:meta_value><![CDATA[5]]></wp:meta_value></wp:postmeta>
<wp:postmeta><wp:meta_key><![CDATA[attribute_pa_color]]></wp:meta_key><wp:meta_value><![CDATA[blue]]></wp:meta_value></wp:postmeta>
</item>
</channel></rss>`;
    const env = parseWooCommerceExport(xml, "t")!;
    expect(env.entries).toHaveLength(1);
    expect(env.entries[0].ecommerce?.sku).toBe("HOOD");
    expect(env.entries[0].ecommerce?.price).toBe(40);
    expect(env.entries[0].ecommerce?.variants).toHaveLength(1);
    expect(env.entries[0].ecommerce?.variants[0].sku).toBe("HOOD-BL");
    expect(env.entries[0].ecommerce?.inventoryQuantity).toBe(5);
  });

  it("Shopify", async () => {
    const { parseShopifyExport } = await import("@plugins/smart-importer/parsers/ecommerce");
    const j = JSON.stringify({
      products: [
        {
          id: 1,
          title: "Shirt",
          handle: "shirt",
          variants: [{ sku: "S1", price: "29.99", inventory_quantity: "10" }],
        },
      ],
    });
    expect(parseShopifyExport(j, "t")!.entries[0].ecommerce?.price).toBe(29.99);
  });
  it("Magento", async () => {
    const { parseMagentoExport } = await import("@plugins/smart-importer/parsers/ecommerce");
    expect(
      parseMagentoExport(JSON.stringify([{ sku: "M1", name: "MP", price: "49.99" }]), "t")!
        .entries[0].ecommerce?.sku,
    ).toBe("M1");
  });
  it("PrestaShop", async () => {
    const { parsePrestaShopExport } = await import("@plugins/smart-importer/parsers/ecommerce");
    const csv = "Product ID;Name;Reference;Price;Active\n1;Product A;REF-1;19.99;1";
    const e = parsePrestaShopExport(csv, "t")!;
    expect(e.entries[0].title).toBeTruthy();
  });
});

describe("SaaS Platform Parsers", () => {
  it("Ghost", async () => {
    const { parseGhostExport } = await import("@plugins/smart-importer/parsers/saas");
    const j = JSON.stringify({
      db: [
        {
          data: {
            posts: [{ id: "1", title: "GP", slug: "gp", status: "published" }],
            tags: [],
            users: [],
          },
        },
      ],
    });
    expect(parseGhostExport(j, "t")!.entries[0].title).toBe("GP");
  });
  it("Webflow", async () => {
    const { parseWebflowExport } = await import("@plugins/smart-importer/parsers/saas");
    expect(
      parseWebflowExport("_id,Name,Slug,_archived,_draft\nabc,TP,tp,false,false", "t")!.entries[0]
        .title,
    ).toBe("TP");
  });
  it("HubSpot", async () => {
    const { parseHubSpotExport } = await import("@plugins/smart-importer/parsers/saas");
    expect(
      parseHubSpotExport(
        JSON.stringify({ results: [{ id: "1", properties: { name: "HP" } }] }),
        "t",
      )!.entries[0].title,
    ).toBe("HP");
  });
});

describe("PHP CMS Parsers", () => {
  it("Joomla", async () => {
    const { parseJoomlaExport } = await import("@plugins/smart-importer/parsers/php-cms");
    expect(
      parseJoomlaExport(
        JSON.stringify({
          articles: [{ id: "1", title: "JA", state: "1", introtext: "I", fulltext: "F" }],
        }),
        "t",
      )!.entries[0].title,
    ).toBe("JA");
  });
  it("TYPO3", async () => {
    const { parseTypo3Export } = await import("@plugins/smart-importer/parsers/php-cms");
    expect(
      parseTypo3Export(JSON.stringify([{ uid: 1, title: "TP", bodytext: "C" }]), "t")!.entries[0]
        .title,
    ).toBe("TP");
  });
  it("Craft CMS", async () => {
    const { parseCraftExport } = await import("@plugins/smart-importer/parsers/php-cms");
    const j = JSON.stringify({
      entries: [
        {
          id: 1,
          title: "CE",
          slug: "ce",
          status: "enabled",
          fields: { body: "CB" },
        },
      ],
    });
    expect(parseCraftExport(j, "t")!.entries[0].title).toBe("CE");
  });
});

describe("Universal Parsers", () => {
  it("CSV", async () => {
    const { parseSpreadsheet } = await import("@plugins/smart-importer/parsers/universal");
    expect(parseSpreadsheet("title,content\nA,B", "t")!.entries).toHaveLength(1);
  });
  it("TSV", async () => {
    const { parseSpreadsheet } = await import("@plugins/smart-importer/parsers/universal");
    expect(parseSpreadsheet("name\tdesc\nI1\tD1", "t")!.entries).toHaveLength(1);
  });
  it("CSV below a report preamble, with quoted multi-line cells", async () => {
    const { parseSpreadsheet } = await import("@plugins/smart-importer/parsers/universal");
    const csv = [
      "Bericht-Snapshot",
      "Erstellt am 2026-10-25",
      "",
      '"title","slug","content","legacy_code"',
      '"Erster","/erster","Zeile eins,\r\nZeile zwei",X1',
      '"Zweiter","/zweiter","Nur eine Zeile",X2',
    ].join("\r\n");

    const entries = parseSpreadsheet(csv, "t")!.entries;
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.title)).toEqual(["Erster", "Zweiter"]);
    expect(entries[0].rawCustomFields.content).toBe("Zeile eins,\r\nZeile zwei");
    expect(entries[1].rawCustomFields.legacy_code).toBe("X2");
  });
  it("keeps CSV rows under a content-type filter", async () => {
    const { parseSpreadsheet } = await import("@plugins/smart-importer/parsers/universal");
    const { applyImportFilters } = await import("@plugins/smart-importer/control-plane");

    // The wizard used to send contentTypes: ["entry"] while CSV rows carried no
    // `type`; the filter read `rawCustomFields.type`, defaulted to "default", and
    // dropped every row — dry run then reported "No entries found after filtering".
    const envelope = parseSpreadsheet("title,content\nA,B", "t")!;
    const { filtered, report } = applyImportFilters(envelope, { contentTypes: ["entry"] });
    expect(filtered.entries).toHaveLength(1);
    expect(report.excluded).toBe(0);

    // A sheet that carries its own type column keeps that value.
    const typed = parseSpreadsheet("title,type\nA,article", "t")!;
    expect(typed.entries[0].rawCustomFields.type).toBe("article");
  });
  it("Markdown+YAML", async () => {
    const { parseMarkdownFiles } = await import("@plugins/smart-importer/parsers/universal");
    const e = parseMarkdownFiles(
      [
        {
          path: "p.md",
          content: "---\ntitle: MP\ntags:\n  - tech\n---\n# Hello",
        },
      ],
      "t",
    )!;
    expect(e.entries[0].title).toBe("MP");
    expect(e.entries[0].taxonomies.terms.tags).toContain("tech");
  });
  it("SQL", async () => {
    const { parseSQLDump } = await import("@plugins/smart-importer/parsers/universal");
    expect(
      parseSQLDump(
        'CREATE TABLE posts (id INT, title TEXT);\nINSERT INTO posts (id, title) VALUES (1, "FP");',
        "t",
      )!.entries[0].title,
    ).toBe("FP");
  });
  it("Airtable", async () => {
    const { parseJSONDatabase } = await import("@plugins/smart-importer/parsers/universal");
    const j = JSON.stringify({
      records: [{ id: "r1", fields: { Name: "R1" }, createdTime: "2024-01-01" }],
    });
    expect(parseJSONDatabase(j, "t", "airtable")!.entries).toHaveLength(1);
  });
});

describe("Master Dispatcher", () => {
  it("routes WordPress", async () => {
    const { parseFileToSNC } = await import("@plugins/smart-importer/parsers/index");
    const r = await parseFileToSNC(
      '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><item><title>W</title><wp:post_id>1</wp:post_id><wp:post_type>post</wp:post_type><wp:status>publish</wp:status></item></channel></rss>',
      "wordpress",
      "t",
    );
    expect(r!.sourcePlatform).toBe("wordpress");
  });
  it("routes Drupal", async () => {
    const { parseFileToSNC } = await import("@plugins/smart-importer/parsers/index");
    const r = await parseFileToSNC(
      JSON.stringify({
        data: [{ type: "node--article", id: "1", attributes: { title: "D" } }],
      }),
      "drupal",
      "t",
    );
    expect(r!.sourcePlatform).toBe("drupal");
  });
  it("routes Strapi", async () => {
    const { parseFileToSNC } = await import("@plugins/smart-importer/parsers/index");
    const r = await parseFileToSNC(
      JSON.stringify({ data: [{ id: 1, attributes: { title: "S" } }] }),
      "strapi",
      "t",
    );
    expect(r!.sourcePlatform).toBe("strapi");
  });
  it("routes Shopify", async () => {
    const { parseFileToSNC } = await import("@plugins/smart-importer/parsers/index");
    const r = await parseFileToSNC(
      JSON.stringify({ products: [{ id: 1, title: "P" }] }),
      "shopify",
      "t",
    );
    expect(r!.sourcePlatform).toBe("shopify");
  });
  it("routes CSV", async () => {
    const { parseFileToSNC } = await import("@plugins/smart-importer/parsers/index");
    const r = await parseFileToSNC("title,content\nA,B", "csv", "t");
    expect(r!.sourcePlatform).toBe("csv");
  });
});

describe("AI Co-Pilot", () => {
  it("health score calculates", async () => {
    const { calculateMigrationHealth } = await import("@plugins/smart-importer/ai-co-pilot");
    const entries = [
      {
        externalId: "1",
        title: "T",
        slug: "t",
        status: "draft" as const,
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: {},
        assetsToMirror: [],
      },
    ];
    const mappings = [
      {
        sourceField: "title",
        targetField: "title",
        widgetType: "text",
        confidence: "high" as const,
        action: "map" as const,
      },
    ];
    const report = calculateMigrationHealth(entries, mappings, "posts", {});
    expect(report.status).toBeDefined();
    expect(report.checks.total).toBeGreaterThan(0);
  });
  it("detects no-mappings critical", async () => {
    const { calculateMigrationHealth } = await import("@plugins/smart-importer/ai-co-pilot");
    const entries = [
      {
        externalId: "1",
        title: "T",
        slug: "t",
        status: "draft" as const,
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: {},
        assetsToMirror: [],
      },
    ];
    const report = calculateMigrationHealth(entries, [], "", {});
    expect(report.checks.failed).toBeGreaterThan(0);
  });
  it("smart defaults", async () => {
    const { generateSmartDefaults } = await import("@plugins/smart-importer/ai-co-pilot");
    const e = [
      {
        externalId: "1",
        title: "P1",
        slug: "p1",
        status: "published" as const,
        content: "B1",
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: { type: "post" },
        assetsToMirror: [],
      },
    ];
    const d = generateSmartDefaults(e, "wordpress");
    expect(d.suggestedMappings.length).toBeGreaterThan(0);
    expect(d.conflictStrategy).toBe("skip");
  });
  it("platform guidance", async () => {
    const { getPlatformGuidance } = await import("@plugins/smart-importer/ai-co-pilot");
    expect(getPlatformGuidance("wordpress", "post").length).toBeGreaterThan(0);
    expect(
      getPlatformGuidance("drupal", "article").some((t: string) => t.includes("taxonomy")),
    ).toBe(true);
    expect(getPlatformGuidance("csv", "data").some((t: string) => t.includes("headers"))).toBe(
      true,
    );
  });
});

describe("Performance Engine", () => {
  it("adaptiveBatchSize exists", async () => {
    const { adaptiveBatchSize } = await import("@plugins/smart-importer/performance");
    expect(typeof adaptiveBatchSize).toBe("function");
  });
  it("concurrentMultiStreamImport exists", async () => {
    const { concurrentMultiStreamImport } = await import("@plugins/smart-importer/performance");
    expect(typeof concurrentMultiStreamImport).toBe("function");
  });
});

describe("Plugin Registration", () => {
  it("exports valid plugin v2.1 with freemium tiers", async () => {
    const mod = await import("@plugins/smart-importer/index");
    const plugin = mod.default || mod.smartImporterPlugin;
    expect(plugin.metadata.id).toBe("smart-importer");
    expect(plugin.metadata.version).toBe("2.1.0");
    const supportedFormats = plugin.config?.public?.supportedFormats as
      | { free: string[]; pro: string[] }
      | undefined;
    expect(supportedFormats?.free).toHaveLength(5);
    expect(supportedFormats?.pro.length).toBeGreaterThan(30);
  });
});

describe("smart-importer-advanced", () => {
  describe("Advanced Features", () => {
    it("resolves deep JSONPath with dot notation", async () => {
      const { resolveDeepJsonPath } = await import("@plugins/smart-importer/advanced-features");
      expect(resolveDeepJsonPath({ a: { b: { c: 42 } } }, "a.b.c")).toBe(42);
    });

    it("resolves deep JSONPath with bracket notation", async () => {
      const { resolveDeepJsonPath } = await import("@plugins/smart-importer/advanced-features");
      const obj = { items: [{ name: "A" }, { name: "B" }] };
      expect(resolveDeepJsonPath(obj, "items[0].name")).toBe("A");
      expect(resolveDeepJsonPath(obj, "items[1].name")).toBe("B");
    });

    it("returns fallback for missing paths", async () => {
      const { resolveDeepJsonPath } = await import("@plugins/smart-importer/advanced-features");
      expect(resolveDeepJsonPath({}, "x.y.z", "default")).toBe("default");
    });

    it("generates schema diff with additions", async () => {
      const { generateSchemaDiff } = await import("@plugins/smart-importer/advanced-features");
      const diff = generateSchemaDiff(
        { title: { type: "text" } },
        { title: { type: "text" }, body: { type: "richtext" } },
      );
      expect(diff.isCompatible).toBe(true);
      expect(diff.additions).toHaveLength(1);
      expect(diff.additions[0].fieldName).toBe("body");
    });

    it("detects dangerous type conversions", async () => {
      const { generateSchemaDiff } = await import("@plugins/smart-importer/advanced-features");
      const diff = generateSchemaDiff({ body: { type: "richtext" } }, { body: { type: "number" } });
      expect(diff.isCompatible).toBe(false);
      expect(diff.modifications[0].warning).toBe(true);
    });

    it("detects cyclic dependencies in a graph", async () => {
      const { resolveCyclicDependencies } =
        await import("@plugins/smart-importer/advanced-features");
      const graph = { A: ["B"], B: ["C"], C: ["A"], D: [] };
      const result = resolveCyclicDependencies(graph);
      expect(result.cyclesDetected.length).toBeGreaterThan(0);
      expect(result.orderedCollections).toContain("D");
    });
  });
});

describe("smart-importer-cli", () => {
  describe("smart-importer CLI", () => {
    it("parseCLIArgs extracts command and flags", () => {
      const args = parseCLIArgs([
        "import",
        "--file=export.xml",
        "--format=wordpress",
        "--collection=posts",
        "--import-media",
        "--batch-size=50",
      ]);

      expect(args.command).toBe("import");
      expect(args.file).toBe("export.xml");
      expect(args.format).toBe("wordpress");
      expect(args.collection).toBe("posts");
      expect(args.importMedia).toBe(true);
      expect(args.batchSize).toBe(50);
    });

    it("defaults command to help when empty", () => {
      expect(parseCLIArgs([]).command).toBe("help");
    });
  });
});

describe("smart-importer-completion", () => {
  describe("describeImportCompletion", () => {
    it("keeps the success heading when nothing failed", () => {
      expect(describeImportCompletion({ failed: 0 })).toEqual({
        heading: "Migration Complete",
        failed: 0,
        mediaFailed: 0,
        reasons: [],
      });
    });

    it("treats failed media downloads as an error even when entries imported", () => {
      const summary = describeImportCompletion({
        failed: 0,
        failures: [],
        media: { mirrored: 1, failed: 1 },
      });

      expect(summary.heading).toBe("Completed with errors");
      expect(summary.mediaFailed).toBe(1);
      expect(summary.reasons[0]).toContain("1 media file could not be downloaded");
    });

    it("names failures and includes entry-level reasons", () => {
      const summary = describeImportCompletion({
        failed: 2,
        failures: [
          { externalId: "10", title: "First post", reason: "updateOne is not a function" },
          { externalId: "11", title: "Second post", reason: "Validation failed" },
        ],
      });

      expect(summary.heading).toBe("Completed with errors");
      expect(summary.failed).toBe(2);
      expect(summary.reasons).toEqual([
        "First post: updateOne is not a function",
        "Second post: Validation failed",
      ]);
    });

    it("falls back to the external id when a title is missing", () => {
      const summary = describeImportCompletion({
        failed: 1,
        failures: [{ externalId: "wp-42", reason: "Rejected" }],
      });
      expect(summary.reasons).toEqual(["wp-42: Rejected"]);
    });
  });
});

describe("smart-importer-json-detect", () => {
  describe("detectJsonFormat", () => {
    it("treats a plain array as generic JSON and derives fields from its keys", () => {
      const result = detectJsonFormat([
        { title: "Hello", body: "<p>Text</p>", slug: "hello", author: "Ada" },
      ]);

      expect(result.format).toBe("json");
      expect(result.fieldMappings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: "title", target: "title" }),
          expect.objectContaining({ source: "body", target: "content" }),
          expect.objectContaining({ source: "slug", target: "slug" }),
          expect.objectContaining({ source: "author", target: "author" }),
        ]),
      );
    });

    it("treats a plain { data: [...] } wrapper as generic JSON", () => {
      const result = detectJsonFormat({ data: [{ title: "Hello", content: "Text" }] });

      expect(result.format).toBe("json");
      expect(result.fieldMappings.some((mapping) => mapping.target === "title")).toBe(true);
    });

    it("keeps Sanity only when its NDJSON markers are present", () => {
      const result = detectJsonFormat([{ _id: "doc-1", _type: "post", title: "Hello" }]);
      expect(result.format).toBe("sanity");
    });

    it("keeps Strapi only when its wrapper markers are present", () => {
      const result = detectJsonFormat({
        data: [{ id: 1, attributes: { title: "Hello", content: "Text" } }],
        meta: { pagination: { page: 1 } },
      });
      expect(result.format).toBe("strapi");
    });
  });
});

describe("smart-importer-schema-aware", () => {
  /** Mirrors the website-starter `pages` schema: `body` richtext + `content` Svedit textarea. */
  function pagesSchema(): Schema {
    return {
      fields: [
        { db_fieldName: "title", type: "input", widget: "text", required: true },
        { db_fieldName: "slug", type: "slug", widget: "slug", required: true },
        {
          db_fieldName: "pageType",
          type: "select",
          widget: "select",
          required: true,
          default: "static",
          options: ["static", "template"],
        },
        {
          db_fieldName: "template",
          type: "select",
          widget: "select",
          required: false,
          default: "default",
          options: ["homepage", "default", "search", "product-detail"],
        },
        { db_fieldName: "body", type: "richtext", widget: "richtext", required: false },
        { db_fieldName: "content", type: "textarea", widget: "text", required: false },
      ],
    };
  }

  describe("normalizePayloadForSchema", () => {
    it("moves compiled HTML from `content` onto the schema's richtext `body` field", () => {
      const result = normalizePayloadForSchema(
        { title: "About", slug: "about", content: "<p>Hello</p>" },
        pagesSchema(),
        [],
      );

      expect(result.body).toBe("<p>Hello</p>");
      // The Svedit `content` field must not receive raw HTML.
      expect(result.content).toBeUndefined();
    });

    it("backfills a required select default (pageType static) when no mapping supplies it", () => {
      const result = normalizePayloadForSchema(
        { title: "About", slug: "about", body: "<p>Hello</p>" },
        pagesSchema(),
        [],
      );

      expect(result.pageType).toBe("static");
    });

    it("does not overwrite a value already supplied for a required field", () => {
      const result = normalizePayloadForSchema(
        { title: "About", slug: "about", pageType: "template" },
        pagesSchema(),
        [],
      );

      expect(result.pageType).toBe("template");
    });

    it("leaves a declared richtext `body` value untouched", () => {
      const result = normalizePayloadForSchema(
        { title: "About", slug: "about", body: "<p>Body</p>" },
        pagesSchema(),
        [],
      );

      expect(result.body).toBe("<p>Body</p>");
      expect(result.content).toBeUndefined();
    });

    it("returns the original object when no schema is available", () => {
      const payload = { title: "About", content: "<p>Hello</p>" };
      const result = normalizePayloadForSchema(payload, null, []);
      expect(result).toBe(payload);
    });
  });

  describe("extractSchemaFieldMeta / isRichtextWidget", () => {
    it("detects richtext by widget name and type token", () => {
      expect(isRichtextWidget("RichText")).toBe(true);
      expect(isRichtextWidget("richtext")).toBe(true);
      expect(isRichtextWidget("html")).toBe(true);
      expect(isRichtextWidget("textarea")).toBe(false);
    });

    it("extracts field meta including required + default", () => {
      const meta = extractSchemaFieldMeta(pagesSchema());
      expect(meta.get("body")?.widgetName).toBe("richtext");
      expect(meta.get("pageType")?.required).toBe(true);
      expect(meta.get("pageType")?.hasDefault).toBe(true);
      expect(meta.get("pageType")?.defaultValue).toBe("static");
      expect(meta.get("template")?.required).toBe(false);
    });

    it("returns an empty map for a missing or fieldless schema", () => {
      expect(extractSchemaFieldMeta(null)).toEqual(new Map());
      expect(extractSchemaFieldMeta(undefined)).toEqual(new Map());
      expect(extractSchemaFieldMeta({ fields: [] })).toEqual(new Map());
    });
  });
});

describe("smart-importer-regressions", () => {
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
      expect(db.rows("posts").map((row: SmartImporterMockRow) => row.status)).toEqual([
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
      expect(airgap.rows("posts").map((row: SmartImporterMockRow) => row.status)).toEqual([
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
});

describe("smart-importer-wxr", () => {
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

  type StoredRecord = Record<string, unknown>;

  const INVALID_WXR_PATTERN = /Invalid or incomplete WXR file/;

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

      // Existing behaviour stays intact: rich text is preserved and the source
      // status (publish) is written instead of a forced draft.
      expect(String(post!.content)).toContain("Welcome to the first post.");
      expect(post!.status).toBe("publish");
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

  /**
   * Export shaped like a real WordPress download: every value wrapped in CDATA,
   * attachments among the items and one navigation menu entry.
   * Two posts (11 with featured image 101), one page (13), two attachments
   * (101, 102) and a nav_menu_item (90).
   */
  const CDATA_WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/">
<channel>
  <item>
    <title><![CDATA[First Post]]></title>
    <wp:post_id><![CDATA[11]]></wp:post_id>
    <wp:post_name><![CDATA[first-post]]></wp:post_name>
    <wp:status><![CDATA[publish]]></wp:status>
    <wp:post_type><![CDATA[post]]></wp:post_type>
    <wp:post_date><![CDATA[2024-03-01 08:00:00]]></wp:post_date>
    <content:encoded><![CDATA[<p>First body.</p>]]></content:encoded>
    <wp:postmeta>
      <wp:meta_key><![CDATA[_thumbnail_id]]></wp:meta_key>
      <wp:meta_value><![CDATA[101]]></wp:meta_value>
    </wp:postmeta>
  </item>
  <item>
    <title><![CDATA[Second Post]]></title>
    <wp:post_id><![CDATA[12]]></wp:post_id>
    <wp:post_name><![CDATA[second-post]]></wp:post_name>
    <wp:status><![CDATA[publish]]></wp:status>
    <wp:post_type><![CDATA[post]]></wp:post_type>
    <wp:post_date><![CDATA[2024-03-02 08:00:00]]></wp:post_date>
    <content:encoded><![CDATA[<p>Second body.</p>]]></content:encoded>
  </item>
  <item>
    <title><![CDATA[Landing Page]]></title>
    <wp:post_id><![CDATA[13]]></wp:post_id>
    <wp:post_name><![CDATA[landing-page]]></wp:post_name>
    <wp:status><![CDATA[publish]]></wp:status>
    <wp:post_type><![CDATA[page]]></wp:post_type>
    <wp:post_date><![CDATA[2024-03-03 08:00:00]]></wp:post_date>
    <content:encoded><![CDATA[<p>Landing page body.</p>]]></content:encoded>
  </item>
  <item>
    <title><![CDATA[Hero Image]]></title>
    <wp:post_id><![CDATA[101]]></wp:post_id>
    <wp:post_type><![CDATA[attachment]]></wp:post_type>
    <wp:attachment_url><![CDATA[https://example.com/wp-content/uploads/hero.jpg]]></wp:attachment_url>
  </item>
  <item>
    <title><![CDATA[Unused Image]]></title>
    <wp:post_id><![CDATA[102]]></wp:post_id>
    <wp:post_type><![CDATA[attachment]]></wp:post_type>
    <wp:attachment_url><![CDATA[https://example.com/wp-content/uploads/unused.jpg]]></wp:attachment_url>
  </item>
  <item>
    <title><![CDATA[Home]]></title>
    <wp:post_id><![CDATA[90]]></wp:post_id>
    <wp:post_type><![CDATA[nav_menu_item]]></wp:post_type>
  </item>
</channel>
</rss>`;

  describe("WordPress WXR content-type detection", () => {
    it("reads CDATA-wrapped post types and reports media + skipped items separately", async () => {
      const { detectWordPressContentTypes } =
        await import("@plugins/smart-importer/parsers/wordpress");

      const detection = detectWordPressContentTypes(CDATA_WXR);
      expect(detection.contentTypes).toEqual([
        { type: "post", count: 2 },
        { type: "page", count: 1 },
      ]);
      expect(detection.entryCount).toBe(3);
      expect(detection.mediaCount).toBe(2);
      expect(detection.skippedCount).toBe(1);
    });
  });

  describe("WordPress WXR attachment handling", () => {
    it("never turns an attachment into an entry but still resolves the featured image", async () => {
      const { parseWordPressWXR } = await import("@plugins/smart-importer/parsers/wordpress");

      const envelope = parseWordPressWXR(CDATA_WXR, "txn_wxr_cdata_attachments");
      expect(envelope).not.toBeNull();
      expect(envelope!.entries.map((entry) => entry.slug)).toEqual([
        "first-post",
        "second-post",
        "landing-page",
      ]);
      expect(envelope!.entries.some((entry) => entry.rawCustomFields.type === "attachment")).toBe(
        false,
      );

      const first = envelope!.entries.find((entry) => entry.slug === "first-post");
      expect(first).toBeDefined();
      expect(first!.assetsToMirror).toHaveLength(1);
      expect(first!.assetsToMirror[0]).toMatchObject({
        externalUrl: "https://example.com/wp-content/uploads/hero.jpg",
        originalId: "101",
        fieldTarget: "featuredImage",
        altText: "Hero Image",
      });
    });
  });
});
