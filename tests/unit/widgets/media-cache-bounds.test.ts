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
 * - prime/invalidate keep the DTO and raw-document layers in sync after edits
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEDIA_CACHE_MAX_ENTRIES,
  MEDIA_CACHE_TTL_MS,
  MEDIA_DOC_CACHE_MAX_ENTRIES,
  invalidateMediaCacheEntry,
  loadMediaDocs,
  mediaCache,
  primeMediaCacheEntry,
  resetMediaCache,
} from "@src/widgets/core/media-upload/media-cache";
import type { MediaFile } from "@src/widgets/core/media-upload/types";

function file(id: string, overrides: Partial<MediaFile> = {}): MediaFile {
  return {
    _id: id,
    name: `${id}.jpg`,
    size: 1024,
    type: "image/jpeg",
    url: `/media/${id}.jpg`,
    thumbnailUrl: `/media/${id}-thumb.jpg`,
    ...overrides,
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

  it("serves a primed document after an edit instead of the pre-edit batch cache", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const ids = decodeURIComponent(String(url).split("ids=")[1] ?? "").split(",");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: ids.map((id) => ({
            _id: id,
            filename: `${id}.jpg`,
            mimeType: "image/jpeg",
            size: 1_010_000,
            url: `/files/old/${id}.jpg`,
          })),
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const before = await loadMediaDocs(["doc-edit"]);
    expect(before.get("doc-edit")?.size).toBe(1_010_000);

    const updatedFile = file("doc-edit", {
      size: 605_184,
      url: "/files/new-hash/original/doc-edit.jpg",
      thumbnailUrl: "/files/new-hash/sm/doc-edit.jpg",
    });
    primeMediaCacheEntry(
      "doc-edit",
      {
        _id: "doc-edit",
        filename: "doc-edit.jpg",
        mimeType: "image/jpeg",
        size: 605_184,
        url: "/files/new-hash/original/doc-edit.jpg",
        thumbnails: { sm: { url: "/files/new-hash/sm/doc-edit.jpg" } },
      },
      updatedFile,
    );

    const after = await loadMediaDocs(["doc-edit"]);
    expect(after.get("doc-edit")?.size).toBe(605_184);
    expect(after.get("doc-edit")?.url).toBe("/files/new-hash/original/doc-edit.jpg");
    expect(mediaCache.get("doc-edit")).toEqual(updatedFile);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("drops both layers on invalidateMediaCacheEntry so the next read refetches", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      calls += 1;
      const ids = decodeURIComponent(String(url).split("ids=")[1] ?? "").split(",");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: ids.map((id) => ({ _id: id, size: calls === 1 ? 1024 : 2048 })),
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadMediaDocs(["doc-invalidate"]);
    mediaCache.set("doc-invalidate", file("doc-invalidate"));
    invalidateMediaCacheEntry("doc-invalidate");
    expect(mediaCache.get("doc-invalidate")).toBeUndefined();

    const after = await loadMediaDocs(["doc-invalidate"]);
    expect(after.get("doc-invalidate")?.size).toBe(2048);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a pre-edit in-flight batch cannot overwrite a primed document", async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const ids = decodeURIComponent(String(url).split("ids=")[1] ?? "").split(",");
      await gate;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: ids.map((id) => ({ _id: id, size: 1_010_000, url: `/files/old/${id}.jpg` })),
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = loadMediaDocs(["doc-race"]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const updated = file("doc-race", {
      size: 605_184,
      url: "/files/new-hash/original/doc-race.jpg",
    });
    primeMediaCacheEntry(
      "doc-race",
      { _id: "doc-race", size: 605_184, url: "/files/new-hash/original/doc-race.jpg" },
      updated,
    );
    releaseFetch();

    const docs = await pending;
    expect(docs.get("doc-race")?.size).toBe(605_184);
    expect(mediaCache.get("doc-race")).toEqual(updated);

    const again = await loadMediaDocs(["doc-race"]);
    expect(again.get("doc-race")?.size).toBe(605_184);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
