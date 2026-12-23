/**
 * @file tests/unit/utils/tus-upload-client.test.ts
 * @description Unit tests for the browser TUS uploader resume/retry paths.
 *
 * Runs under jsdom so `File`, `localStorage`, `btoa`, and `TextEncoder` exist.
 * fetch is stubbed; retry delays are driven with fake timers (no fixed sleeps).
 */
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadFileViaTus } from "@utils/media/tus-upload-client";

function fakeFile(name: string, size: number): File {
  return {
    name,
    size,
    type: "image/png",
    lastModified: 1_700_000_000_000,
    slice: (start = 0, end = size) => new Blob([new Uint8Array(end - start)]),
  } as unknown as File;
}

const SIZE = 7 * 1024 * 1024;

function savedKey(file: File): string {
  return `svelty:tus:${file.name}|${file.size}|${file.lastModified}`;
}

describe("uploadFileViaTus", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns false when a resumed session's HEAD returns a non-ok status", async () => {
    const file = fakeFile("big.png", SIZE);
    localStorage.setItem(
      savedKey(file),
      JSON.stringify({ url: "http://x/upload/1", offset: 0, size: SIZE }),
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 500,
      ok: false,
      text: async () => "boom",
      headers: { get: () => null },
    }) as unknown as typeof fetch;

    const result = await uploadFileViaTus(file, {});

    expect(result.success).toBe(false);
    expect(result.status).toBe(500);
  });

  it("returns the server error when session creation is rejected", async () => {
    const file = fakeFile("big.png", SIZE);

    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 400,
      ok: false,
      text: async () => "bad request",
      headers: { get: () => null },
    }) as unknown as typeof fetch;

    const result = await uploadFileViaTus(file, {});

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
  });

  it("retries a 5xx patch failure then surfaces the status", async () => {
    const file = fakeFile("big.png", SIZE);

    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          headers: {
            get: (k: string) =>
              k === "location" ? "http://x/upload/1" : k === "x-upload-token" ? "tok" : null,
          },
          text: async () => "",
        });
      }
      if (init?.method === "PATCH") {
        return Promise.resolve({
          status: 500,
          ok: false,
          text: async () => "server error",
          headers: { get: () => null },
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
      });
    }) as unknown as typeof fetch;

    vi.useFakeTimers();
    const promise = uploadFileViaTus(file, {});
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.status).toBe(500);
  });

  it("retries a generic patch failure then surfaces the error", async () => {
    const file = fakeFile("big.png", SIZE);

    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          headers: {
            get: (k: string) =>
              k === "location" ? "http://x/upload/1" : k === "x-upload-token" ? "tok" : null,
          },
          text: async () => "",
        });
      }
      if (init?.method === "PATCH") {
        return Promise.reject(new Error("network down"));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
      });
    }) as unknown as typeof fetch;

    vi.useFakeTimers();
    const promise = uploadFileViaTus(file, {});
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.message).toBe("network down");
  });

  it("uploads a single chunk and returns the media id", async () => {
    const file = fakeFile("big.png", SIZE);

    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          headers: {
            get: (k: string) =>
              k === "location" ? "http://x/upload/1" : k === "x-upload-token" ? "tok" : null,
          },
          text: async () => "",
        });
      }
      if (init?.method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 204,
          headers: {
            get: (k: string) =>
              k === "upload-offset" ? String(SIZE) : k === "x-media-id" ? "m1" : null,
          },
          text: async () => "",
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
      });
    }) as unknown as typeof fetch;

    const result = await uploadFileViaTus(file, {});

    expect(result).toEqual({ success: true, mediaId: "m1" });
    expect(localStorage.getItem(savedKey(file))).toBeNull();
  });
});
