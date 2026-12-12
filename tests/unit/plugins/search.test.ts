/**
 * @file tests/unit/plugins/search.test.ts
 * @description Site Search plugin — query contract, projection allowlist and
 * public-route declaration. Uses an injected reader so no adapter or database
 * is required.
 */

import { describe, expect, it, vi } from "vitest";
import type { DatabaseId, ISODateString } from "@content/types";
import type { DatabaseResult, FindOptions, QueryFilter } from "@databases/db-interface";
import { searchPlugin } from "@src/plugins/search";
import {
  buildSearchFilter,
  runSiteSearch,
  type SearchCollectionReader,
  type SearchRow,
} from "@src/plugins/search/search.server";
import {
  clampMaxResults,
  normalizeSearchSettings,
  SEARCH_DEFAULT_MAX_RESULTS,
  SEARCH_HARD_MAX_RESULTS,
} from "@src/plugins/search/settings";

// The query engine imports the boot-time database and plugin registry. Neither
// is used by the pure contract under test, so keep the module graph light.
vi.mock("@src/databases/db", () => ({ getDb: vi.fn() }));
vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: { getDecryptedSettings: vi.fn() },
}));

interface ReaderCall {
  collection: string;
  query: QueryFilter<SearchRow>;
  options: FindOptions<SearchRow>;
}

function createReader(rowsByCollection: Record<string, SearchRow[]>): {
  reader: SearchCollectionReader;
  calls: ReaderCall[];
} {
  const calls: ReaderCall[] = [];
  const reader: SearchCollectionReader = {
    async findMany(collection, query, options): Promise<DatabaseResult<SearchRow[]>> {
      calls.push({ collection, query, options });
      return { success: true, data: rowsByCollection[collection] ?? [] };
    },
  };
  return { reader, calls };
}

function makeRow(index: number, overrides: Partial<SearchRow> = {}): SearchRow {
  return {
    _id: `row-${index}` as DatabaseId,
    createdAt: "2026-01-01T00:00:00.000Z" as ISODateString,
    updatedAt: "2026-01-01T00:00:00.000Z" as ISODateString,
    status: "publish",
    title: `Hello world ${index}`,
    slug: `hello-world-${index}`,
    excerpt: `Excerpt ${index}`,
    ...overrides,
  };
}

function routePart() {
  const part = searchPlugin.parts?.find((entry) => entry.type === "route");
  if (!part || part.type !== "route") throw new Error("search plugin route part is missing");
  return part;
}

function settingsPart() {
  const part = searchPlugin.parts?.find((entry) => entry.type === "settings");
  if (!part || part.type !== "settings") throw new Error("search plugin settings part is missing");
  return part;
}

describe("search plugin declaration", () => {
  it("declares the public search route deliberately", () => {
    const part = routePart();

    expect(part.routes).toHaveLength(1);
    expect(part.routes[0]).toMatchObject({
      path: "/api/plugins/search",
      method: "GET",
      requiredCapabilities: "public",
    });
    // Public is the explicit opt-out, not an empty capability list.
    expect(part.routes[0].requiredCapabilities).not.toEqual([]);
  });

  it("advertises the result cap as 10 by default and 50 at the hard ceiling", () => {
    const field = settingsPart().declaration.fields.find((entry) => entry.name === "maxResults");

    expect(field).toMatchObject({
      type: "number",
      default: SEARCH_DEFAULT_MAX_RESULTS,
      min: 1,
      max: SEARCH_HARD_MAX_RESULTS,
    });
    expect(SEARCH_DEFAULT_MAX_RESULTS).toBe(10);
    expect(SEARCH_HARD_MAX_RESULTS).toBe(50);
  });
});

describe("search settings", () => {
  it("keeps only valid identifiers and clamps the result cap", () => {
    const settings = normalizeSearchSettings({
      enabledCollections: "pages, posts, posts;DROP, pages, blog",
      searchableFields: "title, bad field, title, excerpt",
      maxResults: "999",
    });

    expect(settings.collections).toEqual(["pages", "posts", "blog"]);
    expect(settings.fields).toEqual(["title", "excerpt"]);
    expect(settings.maxResults).toBe(50);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxResults(Number.NaN)).toBe(SEARCH_DEFAULT_MAX_RESULTS);
  });

  it("never allowlists auth/system collections, even when configured", () => {
    const settings = normalizeSearchSettings({
      enabledCollections: "users,audit_logs,system_settings,roles,pages,pages",
    });

    expect(settings.collections).toEqual(["pages"]);
  });

  it("fails closed when no collection is allowlisted", async () => {
    const { reader, calls } = createReader({ pages: [makeRow(1)] });
    const settings = normalizeSearchSettings({ enabledCollections: "" });

    const outcome = await runSiteSearch({ reader, tenantId: "tenant-empty", q: "hello", settings });

    expect(outcome).toEqual({ ok: true, results: [] });
    expect(calls).toHaveLength(0);
  });
});

describe("runSiteSearch", () => {
  const settings = normalizeSearchSettings({
    enabledCollections: "pages, posts",
    searchableFields: "title, excerpt",
    maxResults: 10,
  });

  it("rejects a query shorter than two characters without touching the adapter", async () => {
    const { reader, calls } = createReader({ pages: [makeRow(1)] });

    const outcome = await runSiteSearch({ reader, tenantId: "tenant-a", q: " a ", settings });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("caps the per-collection limit and the combined result set at 50", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => makeRow(index));
    const { reader, calls } = createReader({ pages: rows, posts: rows });
    const uncapped = normalizeSearchSettings({
      enabledCollections: "pages, posts",
      searchableFields: "title",
      maxResults: 999,
    });

    const outcome = await runSiteSearch({
      reader,
      tenantId: "tenant-a",
      q: "hello",
      settings: uncapped,
    });

    expect(uncapped.maxResults).toBe(SEARCH_HARD_MAX_RESULTS);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.options.limit).toBe(SEARCH_HARD_MAX_RESULTS);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.results).toHaveLength(SEARCH_HARD_MAX_RESULTS);
  });

  it("scopes every query to published rows and to the caller tenant", async () => {
    const { reader, calls } = createReader({ pages: [makeRow(1)], posts: [] });

    await runSiteSearch({ reader, tenantId: "tenant-from-locals", q: "hello", settings });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.query.status).toBe("publish");
      expect(call.options.tenantId).toBe("tenant-from-locals");
      expect(call.query.$or).toHaveLength(2);
      expect(call.query.$or?.[0]).toHaveProperty("title");
    }

    const filter = buildSearchFilter("hello", settings.fields);
    expect(filter?.status).toBe("publish");
    expect(filter?.$or).toHaveLength(2);
  });

  it("returns only the five public fields, never system or private columns", async () => {
    const row = makeRow(7, {
      tenantId: "tenant-secret" as DatabaseId,
      isDeleted: false,
      deletedAt: "2026-02-01T00:00:00.000Z" as ISODateString,
      secret: "do-not-leak",
      passwordHash: "do-not-leak-either",
      data: { private: "do-not-leak-from-data" },
    });
    const { reader } = createReader({ pages: [row] });

    const outcome = await runSiteSearch({
      reader,
      tenantId: "tenant-a",
      q: "hello",
      settings: normalizeSearchSettings({
        enabledCollections: "pages",
        searchableFields: "title",
        maxResults: 10,
      }),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const [hit] = outcome.results;
    expect(hit).toEqual({
      id: "row-7",
      collection: "pages",
      title: "Hello world 7",
      slug: "hello-world-7",
      excerpt: "Excerpt 7",
    });
    expect(Object.keys(hit).sort()).toEqual(["collection", "excerpt", "id", "slug", "title"]);

    const serialised = JSON.stringify(hit);
    expect(serialised).not.toContain("do-not-leak");
    expect(serialised).not.toContain("tenant-secret");
    expect(serialised).not.toContain("isDeleted");
  });
});
