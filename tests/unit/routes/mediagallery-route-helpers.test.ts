/**
 * @file tests/unit/routes/mediagallery-route-helpers.test.ts
 * @description Pure helpers for the media gallery route: grid windowing math and
 * the debounced search / advanced filter URL contract.
 *
 * Features:
 * - Column-track counting, row-aligned window bounds, spacer heights
 * - Canonical `?q=` search, legacy alias removal, page reset, filter validation
 * - Sorting, date bounds, and client/URL criteria split
 */

import { describe, expect, it, afterEach, vi } from "vitest";
import {
  computeGridWindow,
  countGridColumns,
  shouldVirtualize,
} from "../../../src/routes/(app)/mediagallery/grid-window";
import {
  buildMediaAdvancedSearchUrl,
  buildMediaSearchUrl,
  clientSideCriteria,
  MEDIA_SEARCH_MAX_LENGTH,
  structuredFiltersFromCriteria,
} from "../../../src/routes/(app)/mediagallery/media-search-query";
import {
  compareCreatedAt,
  compareMedia,
  dateBoundToIso,
  matchesDateBounds,
  type MediaSortRecord,
} from "../../../src/routes/(app)/mediagallery/media-sort";
import type { SearchCriteria } from "@utils/media/advanced-search";
import { readMediaStructuredFilters } from "@utils/media/media-query-filters";

describe("mediagallery-grid-window", () => {
  describe("countGridColumns", () => {
    it("counts a resolved auto-fill track list", () => {
      expect(countGridColumns("180px 180px 180px")).toBe(3);
    });

    it("treats a sizing function as one track", () => {
      expect(countGridColumns("minmax(140px, 1fr) minmax(140px, 1fr)")).toBe(2);
    });

    it("returns 0 when the grid has not resolved", () => {
      expect(countGridColumns("")).toBe(0);
      expect(countGridColumns("none")).toBe(0);
    });
  });

  describe("shouldVirtualize", () => {
    it("keeps the batch reveal at the threshold and windows above it", () => {
      expect(shouldVirtualize(500, 500)).toBe(false);
      expect(shouldVirtualize(501, 500)).toBe(true);
    });
  });

  describe("computeGridWindow", () => {
    const base = {
      columns: 4,
      rowHeight: 200,
      rowGap: 20,
      viewportHeight: 800,
      overscanRows: 3,
    };

    it("returns an empty window for an empty list", () => {
      expect(computeGridWindow({ ...base, totalItems: 0, scrollTop: 0 })).toEqual({
        startIndex: 0,
        endIndex: 0,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
        totalRows: 0,
        firstRow: 0,
        lastRow: 0,
      });
    });

    it("starts at the top with a bottom spacer only", () => {
      const window = computeGridWindow({ ...base, totalItems: 100, scrollTop: 0 });

      // 25 rows; viewport = 4 visible rows (+1 partial) + 3 overscan.
      expect(window.totalRows).toBe(25);
      expect(window.firstRow).toBe(0);
      expect(window.lastRow).toBe(8);
      expect(window.startIndex).toBe(0);
      expect(window.endIndex).toBe(32);
      expect(window.topSpacerHeight).toBe(0);
      expect(window.bottomSpacerHeight).toBe((25 - 8) * (200 + 20) - 20);
    });

    it("centres the window on a deep scroll position and preserves both spacers", () => {
      // Row 10 + a partial row.
      const window = computeGridWindow({ ...base, totalItems: 100, scrollTop: 10 * 220 + 50 });

      expect(window.firstRow).toBe(7);
      expect(window.lastRow).toBe(18);
      expect(window.startIndex).toBe(28);
      expect(window.endIndex).toBe(72);
      expect(window.topSpacerHeight).toBe(7 * 220 - 20);
      expect(window.bottomSpacerHeight).toBe((25 - 18) * 220 - 20);
    });

    it("clamps to the last row and drops the bottom spacer at the end", () => {
      const window = computeGridWindow({ ...base, totalItems: 100, scrollTop: 10_000_000 });

      expect(window.firstRow).toBe(21);
      expect(window.lastRow).toBe(25);
      expect(window.startIndex).toBe(84);
      expect(window.endIndex).toBe(100);
      expect(window.topSpacerHeight).toBe(21 * 220 - 20);
      expect(window.bottomSpacerHeight).toBe(0);
    });

    it("mounts the whole list when a row is a single row", () => {
      const window = computeGridWindow({
        ...base,
        totalItems: 2,
        scrollTop: 4_000,
        overscanRows: 0,
      });

      expect(window.totalRows).toBe(1);
      expect(window.startIndex).toBe(0);
      expect(window.endIndex).toBe(2);
      expect(window.topSpacerHeight).toBe(0);
      expect(window.bottomSpacerHeight).toBe(0);
    });

    it("mounts everything before layout has measured the tile height", () => {
      const window = computeGridWindow({
        ...base,
        rowHeight: 0,
        rowGap: 0,
        totalItems: 600,
        scrollTop: 1_000,
      });

      expect(window.startIndex).toBe(0);
      expect(window.endIndex).toBe(600);
    });

    it("clamps a zero column count to a single column", () => {
      const window = computeGridWindow({
        ...base,
        columns: 0,
        totalItems: 6,
        scrollTop: 0,
      });

      expect(window.totalRows).toBe(6);
      expect(window.startIndex).toBe(0);
    });
  });
});

describe("mediagallery-search-query", () => {
  /** The comparator that lived inline in `+page.svelte` before this helper. */
  function legacyCreatedAt(a: string | null | undefined, b: string | null | undefined): number {
    return new Date(a || 0).getTime() - new Date(b || 0).getTime();
  }

  const ISO_EARLY = "2023-01-01T00:00:00.000Z";
  const ISO_MID = "2024-06-15T12:30:00.000Z";
  const ISO_LATE = "2025-11-07T09:00:00.000Z";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("buildMediaSearchUrl", () => {
    it("writes q and drops a stale page offset", () => {
      const url = buildMediaSearchUrl(
        "http://localhost/mediagallery?folderId=f1&page=7&type=image",
        "logo",
      );

      expect(url.searchParams.get("q")).toBe("logo");
      expect(url.searchParams.get("page")).toBeNull();
      expect(url.searchParams.get("folderId")).toBe("f1");
      expect(url.searchParams.get("type")).toBe("image");
    });

    it("clears q, the legacy alias and the page offset", () => {
      const url = buildMediaSearchUrl(
        "http://localhost/mediagallery?q=old&search=legacy&page=3&sort=filename",
        "   ",
      );

      expect(url.searchParams.has("q")).toBe(false);
      expect(url.searchParams.has("search")).toBe(false);
      expect(url.searchParams.has("page")).toBe(false);
      expect(url.searchParams.get("sort")).toBe("filename");
    });

    it("normalises the legacy alias to q", () => {
      const url = buildMediaSearchUrl("http://localhost/mediagallery?search=legacy", "next");

      expect(url.searchParams.get("q")).toBe("next");
      expect(url.searchParams.has("search")).toBe(false);
    });

    it("caps the query at the loader's limit", () => {
      const url = buildMediaSearchUrl("http://localhost/mediagallery", "x".repeat(250));

      expect(url.searchParams.get("q")).toHaveLength(MEDIA_SEARCH_MAX_LENGTH);
    });
  });

  describe("readMediaStructuredFilters", () => {
    it("parses every supported param", () => {
      const filters = readMediaStructuredFilters(
        new URLSearchParams({
          mime: "image/png,image/jpeg",
          minSize: "1024",
          maxSize: "2048",
          minWidth: "800",
          maxWidth: "4000",
          minHeight: "600",
          maxHeight: "3000",
        }),
      );

      expect(filters).toEqual({
        mimeTypes: ["image/png", "image/jpeg"],
        minSize: 1024,
        maxSize: 2048,
        minWidth: 800,
        maxWidth: 4000,
        minHeight: 600,
        maxHeight: 3000,
      });
    });

    it("accepts repeated ?mime= params and folds case", () => {
      const filters = readMediaStructuredFilters(
        new URLSearchParams([
          ["mime", "IMAGE/PNG"],
          ["mime", "video/webm"],
        ]),
      );

      expect(filters.mimeTypes).toEqual(["image/png", "video/webm"]);
    });

    it("ignores invalid sizes, dimensions and MIME values", () => {
      const filters = readMediaStructuredFilters(
        new URLSearchParams({
          mime: "png, image/png, image/png; charset=utf-8",
          minSize: "abc",
          maxSize: "-5",
          minWidth: "0",
          maxWidth: "1.5",
          minHeight: "10px",
          maxHeight: "500000",
        }),
      );

      // Only the complete MIME token survives; every number is rejected
      // (`500000` px exceeds the cap, `10px` is not a number).
      expect(filters).toEqual({ mimeTypes: ["image/png"] });
    });

    it("drops an inverted range instead of pinning an empty result set", () => {
      const filters = readMediaStructuredFilters(
        new URLSearchParams({ minSize: "5000", maxSize: "10" }),
      );

      expect(filters.minSize).toBeUndefined();
      expect(filters.maxSize).toBeUndefined();
    });

    it("returns an empty object for an unfiltered URL", () => {
      expect(readMediaStructuredFilters(new URLSearchParams())).toEqual({});
    });
  });

  describe("buildMediaAdvancedSearchUrl", () => {
    it("writes the filters, syncs jsonPath and resets paging", () => {
      const url = buildMediaAdvancedSearchUrl(
        "http://localhost/mediagallery?folderId=f1&page=7&type=image&mime=image/gif",
        { mimeTypes: ["image/png"], minSize: 1024, minWidth: 1920 },
        { jsonPath: "metadata.camera = Canon" },
      );

      expect(url.searchParams.get("mime")).toBe("image/png");
      expect(url.searchParams.get("minSize")).toBe("1024");
      expect(url.searchParams.get("minWidth")).toBe("1920");
      expect(url.searchParams.get("jsonPath")).toBe("metadata.camera = Canon");
      // Stale offset is gone; unrelated params survive.
      expect(url.searchParams.has("page")).toBe(false);
      expect(url.searchParams.get("folderId")).toBe("f1");
      expect(url.searchParams.get("type")).toBe("image");
    });

    it("removes bounds the new search no longer carries", () => {
      const url = buildMediaAdvancedSearchUrl(
        "http://localhost/mediagallery?mime=image/png&maxSize=2048&maxHeight=1080",
        { minWidth: 100 },
      );

      expect(url.searchParams.has("mime")).toBe(false);
      expect(url.searchParams.has("maxSize")).toBe(false);
      expect(url.searchParams.has("maxHeight")).toBe(false);
      expect(url.searchParams.get("minWidth")).toBe("100");
    });

    it("leaves jsonPath untouched when the caller does not supply it", () => {
      const url = buildMediaAdvancedSearchUrl(
        "http://localhost/mediagallery?jsonPath=a%20%3D%20b",
        {},
      );

      expect(url.searchParams.get("jsonPath")).toBe("a = b");
    });

    it("clears jsonPath when given an empty string", () => {
      const url = buildMediaAdvancedSearchUrl(
        "http://localhost/mediagallery?jsonPath=a",
        {},
        {
          jsonPath: "   ",
        },
      );

      expect(url.searchParams.has("jsonPath")).toBe(false);
    });

    it("drops inverted and non-integer values through the shared validator", () => {
      const url = buildMediaAdvancedSearchUrl("http://localhost/mediagallery", {
        minWidth: 5000,
        maxWidth: 10,
        minSize: 0,
      });

      expect(url.searchParams.has("minWidth")).toBe(false);
      expect(url.searchParams.has("maxWidth")).toBe(false);
      expect(url.searchParams.has("minSize")).toBe(false);
    });
  });

  describe("advanced criteria split", () => {
    const criteria: SearchCriteria = {
      filename: "beach",
      fileTypes: ["image/png"],
      minSize: 1024,
      maxSize: 4096,
      minWidth: 800,
      maxWidth: 1920,
      minHeight: 600,
      maxHeight: 1080,
      tags: ["summer"],
      showDuplicatesOnly: true,
    };

    it("keeps only adapter-evaluable fields for the URL", () => {
      expect(structuredFiltersFromCriteria(criteria)).toEqual({
        mimeTypes: ["image/png"],
        minSize: 1024,
        maxSize: 4096,
        minWidth: 800,
        maxWidth: 1920,
        minHeight: 600,
        maxHeight: 1080,
      });
    });

    it("strips the pushed-down fields from the client fallback", () => {
      const residual = clientSideCriteria(criteria);

      expect(residual).toEqual({
        filename: "beach",
        tags: ["summer"],
        showDuplicatesOnly: true,
      });
      // The original criteria object is not mutated.
      expect(criteria.minWidth).toBe(800);
    });
  });

  describe("compareCreatedAt", () => {
    it("sorts ascending (oldest first)", () => {
      expect(compareCreatedAt(ISO_EARLY, ISO_MID)).toBe(-1);
      expect(compareCreatedAt(ISO_LATE, ISO_MID)).toBe(1);
      expect(compareCreatedAt(ISO_MID, ISO_MID)).toBe(0);
    });

    it("uses the lexicographic fast path for canonical ISO without parsing", () => {
      const parseSpy = vi.spyOn(Date, "parse");

      expect(compareCreatedAt(ISO_LATE, ISO_EARLY)).toBe(1);
      expect(compareCreatedAt(ISO_EARLY, ISO_LATE)).toBe(-1);

      expect(parseSpy).not.toHaveBeenCalled();
    });

    it("matches the legacy numeric comparator for valid timestamp strings", () => {
      const valid = [
        ISO_EARLY,
        ISO_MID,
        ISO_LATE,
        "2024-06-15T14:30:00+02:00", // same instant as ISO_MID
        "2024-06-15T12:30:00Z", // no milliseconds, same instant
        "1969-12-31T23:59:59.000Z", // before the epoch
        "2030-02-28T23:59:59.999Z",
      ];

      for (const a of valid) {
        for (const b of valid) {
          expect(Math.sign(compareCreatedAt(a, b))).toBe(Math.sign(legacyCreatedAt(a, b)));
        }
      }
    });

    it("treats equal instants in different ISO forms as equal", () => {
      expect(compareCreatedAt("2024-06-15T12:30:00.000Z", "2024-06-15T14:30:00+02:00")).toBe(0);
      expect(compareCreatedAt("2024-06-15T12:30:00.000Z", "2024-06-15T12:30:00Z")).toBe(0);
    });

    it("pins missing values to the epoch", () => {
      expect(compareCreatedAt(undefined, ISO_EARLY)).toBe(-1);
      expect(compareCreatedAt(null, ISO_EARLY)).toBe(-1);
      expect(compareCreatedAt("", ISO_EARLY)).toBe(-1);
      expect(compareCreatedAt(undefined, null)).toBe(0);
      expect(compareCreatedAt(undefined, "1969-12-31T23:59:59.000Z")).toBe(1);
    });

    it("pins non-ISO garbage to the epoch deterministically", () => {
      for (const garbage of ["not-a-date", "2024-13-45", "NaN", "   "]) {
        expect(compareCreatedAt(garbage, ISO_MID)).toBe(-1);
        expect(compareCreatedAt(ISO_MID, garbage)).toBe(1);
        expect(compareCreatedAt(garbage, undefined)).toBe(0);
        expect(compareCreatedAt(garbage, "another-not-a-date")).toBe(0);
      }
    });

    it("never returns NaN", () => {
      const values = [ISO_MID, undefined, null, "", "garbage", "2024-06-15T12:30:00Z"];

      for (const a of values) {
        for (const b of values) {
          expect(Number.isNaN(compareCreatedAt(a, b))).toBe(false);
        }
      }
    });
  });

  describe("compareMedia", () => {
    const items: MediaSortRecord[] = [
      { filename: "b.png", createdAt: ISO_MID, size: 200 },
      { filename: "a.png", createdAt: ISO_LATE, size: 100 },
      { filename: "c.png", createdAt: ISO_EARLY, size: 300 },
    ];

    it("newest / oldest match the legacy ordering", () => {
      const newest = [...items].sort((a, b) => compareMedia(a, b, "newest"));
      const oldest = [...items].sort((a, b) => compareMedia(a, b, "oldest"));

      expect(newest.map((item) => item.filename)).toEqual(["a.png", "b.png", "c.png"]);
      expect(oldest.map((item) => item.filename)).toEqual(["c.png", "b.png", "a.png"]);

      const legacyNewest = [...items].sort((a, b) => legacyCreatedAt(b.createdAt, a.createdAt));
      const legacyOldest = [...items].sort((a, b) => legacyCreatedAt(a.createdAt, b.createdAt));
      expect(newest.map((item) => item.filename)).toEqual(
        legacyNewest.map((item) => item.filename),
      );
      expect(oldest.map((item) => item.filename)).toEqual(
        legacyOldest.map((item) => item.filename),
      );
    });

    it("keeps name and size ordering identical to the previous switch", () => {
      expect(
        [...items].sort((a, b) => compareMedia(a, b, "name-asc")).map((item) => item.filename),
      ).toEqual(["a.png", "b.png", "c.png"]);
      expect(
        [...items].sort((a, b) => compareMedia(a, b, "name-desc")).map((item) => item.filename),
      ).toEqual(["c.png", "b.png", "a.png"]);
      expect(
        [...items].sort((a, b) => compareMedia(a, b, "size-asc")).map((item) => item.size),
      ).toEqual([100, 200, 300]);
      expect(
        [...items].sort((a, b) => compareMedia(a, b, "size-desc")).map((item) => item.size),
      ).toEqual([300, 200, 100]);
    });

    it("keeps the legacy no-op comparison for rows without a size", () => {
      expect(Number.isNaN(compareMedia({ filename: "remote" }, { size: 1 }, "size-asc"))).toBe(
        true,
      );
      expect(Number.isNaN(compareMedia({ size: 1 }, { filename: "remote" }, "size-desc"))).toBe(
        true,
      );
    });

    it("defaults unknown keys to newest and keeps missing dates at the end", () => {
      const rows: MediaSortRecord[] = [
        { filename: "missing.png" },
        { filename: "old.png", createdAt: ISO_EARLY },
        { filename: "new.png", createdAt: ISO_LATE },
      ];

      expect(
        [...rows].sort((a, b) => compareMedia(a, b, "newest")).map((item) => item.filename),
      ).toEqual(["new.png", "old.png", "missing.png"]);
      expect(
        [...rows].sort((a, b) => compareMedia(a, b, "oldest")).map((item) => item.filename),
      ).toEqual(["missing.png", "old.png", "new.png"]);
    });
  });

  describe("date bounds", () => {
    const after = new Date("2024-01-01T00:00:00.000Z");
    const before = new Date("2024-12-31T23:59:59.999Z");

    it("converts a bound to its canonical ISO form once", () => {
      expect(dateBoundToIso(after)).toBe("2024-01-01T00:00:00.000Z");
      expect(dateBoundToIso(before)).toBe("2024-12-31T23:59:59.999Z");
      expect(dateBoundToIso(new Date("garbage"))).toBeUndefined();
      expect(dateBoundToIso(undefined)).toBeUndefined();
    });

    it("keeps the inclusive legacy filter semantics", () => {
      const afterIso = dateBoundToIso(after);
      const beforeIso = dateBoundToIso(before);

      const legacyKeep = (createdAt: string | null | undefined) =>
        !(new Date(createdAt || 0) < after) && !(new Date(createdAt || 0) > before);

      for (const createdAt of [
        "2023-12-31T23:59:59.999Z",
        "2024-01-01T00:00:00.000Z",
        "2024-06-15T12:30:00.000Z",
        "2024-12-31T23:59:59.999Z",
        "2025-01-01T00:00:00.000Z",
        undefined,
      ]) {
        expect(matchesDateBounds(createdAt, afterIso, beforeIso)).toBe(legacyKeep(createdAt));
      }
    });

    it("treats absent bounds as open ends and an invalid bound as no-ops", () => {
      expect(matchesDateBounds(ISO_MID, undefined, undefined)).toBe(true);
      expect(matchesDateBounds(ISO_EARLY, undefined, dateBoundToIso(before))).toBe(true);
      expect(matchesDateBounds(ISO_LATE, dateBoundToIso(after), undefined)).toBe(true);
      expect(matchesDateBounds(ISO_MID, dateBoundToIso(new Date("garbage")), undefined)).toBe(true);
    });
  });
});
