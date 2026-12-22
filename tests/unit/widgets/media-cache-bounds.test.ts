/**
 * @file tests/unit/widgets/media-cache-bounds.test.ts
 * @description Bounded retention for the Media widget's client caches.
 *
 * `mediaCache` and the coalescer's raw document cache used to be unbounded
 * module Maps, so a long-lived admin tab retained every media file it ever
 * rendered. They are now capped LRUs with a TTL; `resetMediaCache()` keeps
 * clearing both layers.
 *
 * Features:
 * - mediaCache evicts the LRU entry past its entry cap
 * - mediaCache entries expire after the TTL
 * - the raw document cache used by loadMediaDocs is bounded too
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEDIA_CACHE_MAX_ENTRIES,
  MEDIA_CACHE_TTL_MS,
  MEDIA_DOC_CACHE_MAX_ENTRIES,
  loadMediaDocs,
  mediaCache,
  resetMediaCache,
} from "@src/widgets/core/media-upload/media-cache";

function file(id: string) {
  return {
    _id: id,
    name: `${id}.jpg`,
    size: 1024,
    type: "image/jpeg",
    url: `/media/${id}.jpg`,
    thumbnailUrl: `/media/${id}-thumb.jpg`,
  };
}

beforeEach(() => {
  resetMediaCache();
});

afterEach(() => {
  resetMediaCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("media widget cache bounds", () => {
  it("caps mediaCache at its entry limit and evicts the LRU entry", () => {
    const total = MEDIA_CACHE_MAX_ENTRIES + 25;
    for (let i = 0; i < total; i++) {
      mediaCache.set(`id-${i}`, file(`id-${i}`));
    }

    expect(mediaCache.size).toBe(MEDIA_CACHE_MAX_ENTRIES);
    expect(mediaCache.get("id-0")).toBeUndefined();
    expect(mediaCache.get(`id-${total - 1}`)?._id).toBe(`id-${total - 1}`);
  });

  it("expires mediaCache entries after the TTL", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    mediaCache.set("id-ttl", file("id-ttl"));
    expect(mediaCache.get("id-ttl")?._id).toBe("id-ttl");

    vi.advanceTimersByTime(MEDIA_CACHE_TTL_MS + 1);
    expect(mediaCache.get("id-ttl")).toBeUndefined();
  });

  it("caps the raw document cache behind loadMediaDocs", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const ids = decodeURIComponent(String(url).split("ids=")[1] ?? "").split(",");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: ids.filter(Boolean).map((id) => ({ _id: id })),
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const total = MEDIA_DOC_CACHE_MAX_ENTRIES + 1;
    const ids = Array.from({ length: total }, (_, i) => `doc-${i}`);
    await loadMediaDocs(ids);
    const requestsAfterFill = fetchMock.mock.calls.length;
    expect(requestsAfterFill).toBeGreaterThan(1);

    // doc-0 was evicted when the 1001st document entered the 1000-entry LRU.
    await loadMediaDocs(["doc-0"]);
    expect(fetchMock.mock.calls.length).toBe(requestsAfterFill + 1);
  });

  it("resetMediaCache clears both the DTO and raw document layers", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const ids = decodeURIComponent(String(url).split("ids=")[1] ?? "").split(",");
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: ids.map((id) => ({ _id: id })) }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadMediaDocs(["doc-reset"]);
    mediaCache.set("doc-reset", file("doc-reset"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resetMediaCache();
    expect(mediaCache.size).toBe(0);

    await loadMediaDocs(["doc-reset"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
