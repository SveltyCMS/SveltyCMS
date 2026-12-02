/**
 * @file tests/unit/content/status-normalisation.test.ts
 * @description Guards the single content-status vocabulary: the normaliser table,
 * the query clamp, the requested-filter normalisation, and the idempotent
 * `published` -> `publish` repair (dry-run counts, apply, second run = 0).
 *
 * Regression under test: importers wrote `status: "published"` while
 * `applyPublicationToQuery` filtered on `status: "publish"`, so imported content
 * was invisible on every public list.
 *
 * @features
 * - Table-driven normalisation (known, legacy, case, blank, null, unknown)
 * - Negative case: unknown status is never silently turned into "publish"
 * - Query clamp carries both spellings
 * - Repair dry-run/apply/idempotency with a recording adapter
 */

import { describe, expect, it } from "vitest";
import {
  LEGACY_PUBLISHED_STATUS,
  PUBLISHED_STATUS_VALUES,
  StatusTypes,
  isPublishedStatusValue,
  normaliseContentStatus,
} from "@content/status";
import {
  PUBLISHED_STATUS_LIST,
  applyPublicationToQuery,
  isPublishedStatus,
  resolvePublicationFilter,
} from "@utils/security/publication-policy";
import {
  repairLegacyPublishedStatus,
  type RepairAdapter,
} from "../../../scripts/content-status-repair";
import { bulkInsert } from "@plugins/smart-importer/performance";

describe("normaliseContentStatus", () => {
  const table: Array<[unknown, string | null, string]> = [
    ["publish", StatusTypes.publish, "canonical spelling is preserved"],
    ["published", StatusTypes.publish, "legacy adjective form converges"],
    ["PUBLISHED", StatusTypes.publish, "case-insensitive"],
    ["  Published  ", StatusTypes.publish, "whitespace trimmed"],
    ["draft", StatusTypes.draft, "draft preserved"],
    ["archived", StatusTypes.archive, "archived converges to stored archive"],
    ["", null, "empty is reported as null, not thrown"],
    ["   ", null, "blank is reported as null"],
    [null, null, "null input returns null"],
    [undefined, null, "undefined input returns null"],
    [42, null, "non-string returns null"],
  ];

  for (const [input, expected, why] of table) {
    it(`${JSON.stringify(input) ?? "undefined"} -> ${JSON.stringify(expected)} (${why})`, () => {
      expect(normaliseContentStatus(input)).toBe(expected);
    });
  }

  it("passes unknown values through unchanged and never invents a published status", () => {
    const unknown = "Pending Review";
    expect(normaliseContentStatus(unknown)).toBe("Pending Review");
    expect(normaliseContentStatus(unknown)).not.toBe(StatusTypes.publish);
    expect(isPublishedStatusValue(normaliseContentStatus(unknown))).toBe(false);
  });
});

describe("published vocabulary", () => {
  it("the query list is the single source and carries both spellings", () => {
    expect(PUBLISHED_STATUS_LIST).toEqual([StatusTypes.publish, LEGACY_PUBLISHED_STATUS]);
    expect([...PUBLISHED_STATUS_VALUES]).toEqual([StatusTypes.publish, LEGACY_PUBLISHED_STATUS]);
  });

  it("row checks accept both spellings, case-insensitively, and reject the rest", () => {
    expect(isPublishedStatusValue("publish")).toBe(true);
    expect(isPublishedStatusValue("published")).toBe(true);
    expect(isPublishedStatusValue(" PUBLISHED ")).toBe(true);
    expect(isPublishedStatusValue("draft")).toBe(false);
    expect(isPublishedStatusValue("unpublish")).toBe(false);
    expect(isPublishedStatusValue("")).toBe(false);
    expect(isPublishedStatusValue(null)).toBe(false);
    expect(isPublishedStatus({ status: "published" })).toBe(true);
    expect(isPublishedStatus({ status: "draft" })).toBe(false);
    expect(isPublishedStatus(null)).toBe(false);
  });
});

describe("applyPublicationToQuery", () => {
  it("clamps the public filter to the canonical stored value", () => {
    const query = applyPublicationToQuery<Record<string, unknown>>({}, "published");
    expect(query.status).toBe(StatusTypes.publish);
  });

  it("draft filter excludes published rows", () => {
    const query = applyPublicationToQuery<Record<string, unknown>>({}, "draft");
    expect(query.status).toEqual({ $in: [StatusTypes.draft, StatusTypes.unpublish] });
  });

  it("all leaves the query open and published mutates only the caller's object", () => {
    const open = applyPublicationToQuery<Record<string, unknown>>({}, "all");
    expect(open.status).toBeUndefined();

    const source = { path: "/blog" };
    const clamped = applyPublicationToQuery<Record<string, unknown>>(source, "published");
    expect(clamped).toBe(source);
    expect(clamped.status).toBe(StatusTypes.publish);
  });
});

describe("resolvePublicationFilter", () => {
  const privileged = { system: true } as never;
  const anonymous = null;

  it("normalises the requested spelling for privileged callers", () => {
    expect(resolvePublicationFilter(privileged, "publish")).toBe("published");
    expect(resolvePublicationFilter(privileged, "Published")).toBe("published");
    expect(resolvePublicationFilter(privileged, "published")).toBe("published");
    expect(resolvePublicationFilter(privileged, "draft")).toBe("draft");
    expect(resolvePublicationFilter(privileged, "unpublish")).toBe("draft");
    expect(resolvePublicationFilter(privileged, "all")).toBe("all");
    expect(resolvePublicationFilter(privileged, undefined)).toBe("all");
  });

  it("clamps anonymous callers to published regardless of the request", () => {
    expect(resolvePublicationFilter(anonymous, "all")).toBe("published");
    expect(resolvePublicationFilter(anonymous, "draft")).toBe("published");
    expect(resolvePublicationFilter(anonymous, "publish")).toBe("published");
  });
});

describe("repairLegacyPublishedStatus", () => {
  function recordingAdapter(counts: Record<string, number>): {
    adapter: RepairAdapter;
    updates: Array<{ collection: string; query: unknown; data: unknown }>;
  } {
    const updates: Array<{ collection: string; query: unknown; data: unknown }> = [];
    const adapter: RepairAdapter = {
      crud: {
        async count(collection) {
          return { success: true, data: counts[collection] ?? 0 };
        },
        async updateMany(collection, query, data) {
          updates.push({ collection, query, data });
          const matched = counts[collection] ?? 0;
          counts[collection] = 0; // idempotency: rows are canonical now
          return { success: true, data: { modifiedCount: matched } };
        },
      },
    };
    return { adapter, updates };
  }

  it("dry-run counts without writing", async () => {
    const { adapter, updates } = recordingAdapter({ posts: 3, pages: 0 });
    const reports = await repairLegacyPublishedStatus(adapter, ["posts", "pages"]);

    expect(reports).toEqual([
      { collection: "posts", legacyRows: 3, migratedRows: 0, applied: false },
      { collection: "pages", legacyRows: 0, migratedRows: 0, applied: false },
    ]);
    expect(updates).toHaveLength(0);
  });

  it("apply rewrites only legacy rows and is idempotent", async () => {
    const counts: Record<string, number> = { posts: 3 };
    const { adapter, updates } = recordingAdapter(counts);

    const first = await repairLegacyPublishedStatus(adapter, ["posts"], { apply: true });
    expect(first[0]).toMatchObject({ legacyRows: 3, migratedRows: 3, applied: true });
    expect(updates).toEqual([
      { collection: "posts", query: { status: "published" }, data: { status: "publish" } },
    ]);

    const second = await repairLegacyPublishedStatus(adapter, ["posts"], { apply: true });
    expect(second[0]).toMatchObject({ legacyRows: 0, migratedRows: 0 });
    expect(updates).toHaveLength(1);
  });
});

describe("importer write boundary -> public list query", () => {
  it('returns a row the importer wrote with status "published"', async () => {
    const written: Record<string, unknown>[] = [];
    const adapter = {
      type: "unknown",
      crud: {
        insertMany: async (_collection: string, entries: Record<string, unknown>[]) => {
          written.push(...entries.map((entry) => ({ ...entry })));
          return { success: true };
        },
      },
    };

    const result = await bulkInsert(
      adapter,
      "posts",
      [{ path: "/blog/imported", status: "published" }],
      {},
    );

    expect(result.count).toBe(1);
    expect(written).toHaveLength(1);
    // The write boundary must land the stored vocabulary, not the adjective.
    expect(written[0].status).toBe(StatusTypes.publish);

    // The public clamp the list path applies, evaluated against what was written.
    const query = applyPublicationToQuery<Record<string, unknown>>({}, "published");
    const visible = written.filter((row) =>
      Object.entries(query).every(([key, value]) => row[key] === value),
    );
    expect(visible).toHaveLength(1);
    expect(visible[0].path).toBe("/blog/imported");
  });
});
