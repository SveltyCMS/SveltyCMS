/**
 * @vitest-environment jsdom
 * @file tests/unit/utils/entry-version-conflict.test.ts
 * @description Editor side of optimistic locking: the version a form loaded must
 * travel with its save, and a `409 VERSION_CONFLICT` must reach the user as a
 * reload prompt — never a success toast, never a silent overwrite.
 *
 * Contract under test (the server half lives in `optimistic-lock.test.ts`):
 *
 * | Surface                                        | Expected                                  |
 * | ---------------------------------------------- | ----------------------------------------- |
 * | `updateEntry(..., { expectedVersion })`        | `If-Match: "<version>"` on the PATCH       |
 * | `updateEntry(...)` without a version           | no `If-Match` (last-write-wins, unchanged) |
 * | `fetchApi` on `409`                            | `code: VERSION_CONFLICT` + `details`       |
 * | `saveEntry` on `409`                           | reload prompt, `false`, no success toast   |
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const VERSION = "2026-12-01T09:15:00.000Z";
const COLLECTION = "posts-collection-id";
const ENTRY = "entry-1";

vi.mock("@src/stores/collection-store.svelte.ts", () => ({
  collections: {
    active: { _id: "posts-collection-id", status: "draft" },
    activeValue: { _id: "entry-1", updatedAt: "2026-12-01T09:15:00.000Z" },
    mode: "edit",
    resetChanges: vi.fn(),
  },
  setCollectionValue: vi.fn(),
  setMode: vi.fn(),
}));

vi.mock("@src/stores/toast.svelte.ts", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: { USE_ARCHIVE_ON_DELETE: true },
}));

vi.mock("@utils/modal.svelte", () => ({
  showCloneModal: vi.fn(),
  showConfirm: vi.fn(),
  DEFAULT_THEMES: { delete: {}, archive: {} },
}));

vi.mock("@utils/navigation", () => ({
  navigationManager: {
    toList: vi.fn().mockResolvedValue(undefined),
    toEdit: vi.fn(),
    toView: vi.fn(),
  },
}));

import { ifMatchHeaderValue, updateEntry } from "@src/utils/api";
import { saveEntry } from "@src/utils/entry-actions";
import { setCollectionValue } from "@src/stores/collection-store.svelte.ts";
import { toast } from "@src/stores/toast.svelte.ts";
import { showConfirm } from "@utils/modal.svelte";

interface Captured {
  body: unknown;
  headers: Record<string, string>;
  method: string;
  url: string;
}

const calls: Captured[] = [];
let responder: (call: Captured) => { status: number; body: unknown };

/** Minimal Response stand-in: `fetchApi` reads `ok`, `status` and `json()`. */
function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: () => null },
  } as unknown as Response;
}

function header(call: Captured, name: string): string | undefined {
  const key = Object.keys(call.headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? call.headers[key] : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  responder = () => ({
    status: 200,
    body: { success: true, data: { _id: ENTRY, updatedAt: VERSION } },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init: RequestInit = {}) => {
      const call: Captured = {
        url: String(input),
        method: String(init.method ?? "GET").toUpperCase(),
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      const result = responder(call);
      return respond(result.status, result.body);
    }),
  );
});

describe("ifMatchHeaderValue", () => {
  it("quotes a bare version token like the ETag the read path emits", () => {
    expect(ifMatchHeaderValue(VERSION)).toBe(`"${VERSION}"`);
  });

  it("passes an already-quoted token through and renders a Date as ISO", () => {
    expect(ifMatchHeaderValue(`"${VERSION}"`)).toBe(`"${VERSION}"`);
    expect(ifMatchHeaderValue(new Date(VERSION))).toBe(`"${VERSION}"`);
  });

  it("returns undefined for a missing or wildcard version (never disables the check)", () => {
    expect(ifMatchHeaderValue(undefined)).toBeUndefined();
    expect(ifMatchHeaderValue(null)).toBeUndefined();
    expect(ifMatchHeaderValue("   ")).toBeUndefined();
    expect(ifMatchHeaderValue("*")).toBeUndefined();
  });
});

describe("updateEntry — conditional transport", () => {
  it("sends the loaded version as If-Match", async () => {
    await updateEntry(COLLECTION, ENTRY, { title: "Edited" }, { expectedVersion: VERSION });

    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch).toBeDefined();
    expect(header(patch!, "If-Match")).toBe(`"${VERSION}"`);
  });

  it("omits If-Match without a version, keeping last-write-wins", async () => {
    await updateEntry(COLLECTION, ENTRY, { title: "Edited" });

    const patch = calls.find((c) => c.method === "PATCH");
    expect(header(patch!, "If-Match")).toBeUndefined();
  });

  it("maps 409 VERSION_CONFLICT and keeps the current version in details", async () => {
    const currentVersion = "2026-12-01T09:20:00.000Z";
    responder = () => ({
      status: 409,
      body: {
        success: false,
        code: "VERSION_CONFLICT",
        message: "The entry changed since it was loaded",
        details: { currentVersion },
      },
    });

    const result = await updateEntry(COLLECTION, ENTRY, {}, { expectedVersion: VERSION });

    expect(result.success).toBe(false);
    expect(result.code).toBe("VERSION_CONFLICT");
    expect((result.details as { currentVersion?: string }).currentVersion).toBe(currentVersion);
  });
});

describe("saveEntry — conflict surfacing", () => {
  beforeEach(() => {
    // First scenario of every test: the write is refused because a peer saved first.
    responder = () => ({
      status: 409,
      body: {
        success: false,
        code: "VERSION_CONFLICT",
        message: "The entry changed since it was loaded",
        details: { currentVersion: "2026-12-01T09:20:00.000Z" },
      },
    });
    vi.mocked(showConfirm).mockResolvedValue(false);
  });

  it("makes the save conditional on the version the form loaded", async () => {
    await saveEntry({ _id: ENTRY, title: "Mine", status: "draft", updatedAt: VERSION });

    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch).toBeDefined();
    expect(header(patch!, "If-Match")).toBe(`"${VERSION}"`);
  });

  it("prompts to reload on 409 and reports no success", async () => {
    const saved = await saveEntry({
      _id: ENTRY,
      title: "Mine",
      status: "draft",
      updatedAt: VERSION,
    });

    expect(saved).toBe(false);
    expect(showConfirm).toHaveBeenCalledTimes(1);
    const prompt = vi.mocked(showConfirm).mock.calls[0][0];
    expect(String(prompt.title)).toMatch(/changed/i);
    expect(String(prompt.confirmText)).toMatch(/reload/i);
    // The stored row carries the peer's version, so the prompt can name it.
    expect(String(prompt.body)).toContain("2026-12-01T09:20:00.000Z");

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(setCollectionValue).not.toHaveBeenCalled();
  });

  it("keeps the local edits and warns when the user declines the reload", async () => {
    const saved = await saveEntry({
      _id: ENTRY,
      title: "Mine",
      status: "draft",
      updatedAt: VERSION,
    });

    expect(saved).toBe(false);
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(String((vi.mocked(toast.warning).mock.calls[0][0] as { title?: string }).title)).toMatch(
      /Not saved/i,
    );
    expect(toast.success).not.toHaveBeenCalled();
    // Nothing re-read, nothing overwritten.
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(0);
  });

  it("reloads the stored row when the user accepts", async () => {
    vi.mocked(showConfirm).mockResolvedValue(true);
    responder = (call) =>
      call.method === "GET"
        ? {
            status: 200,
            body: {
              success: true,
              data: { _id: ENTRY, title: "Theirs", updatedAt: "2026-12-01T09:20:00.000Z" },
            },
          }
        : {
            status: 409,
            body: {
              success: false,
              code: "VERSION_CONFLICT",
              message: "conflict",
              details: { currentVersion: "2026-12-01T09:20:00.000Z" },
            },
          };

    const saved = await saveEntry({
      _id: ENTRY,
      title: "Mine",
      status: "draft",
      updatedAt: VERSION,
    });

    expect(saved).toBe(false);
    const get = calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/api/collections/${COLLECTION}/${ENTRY}`);
    expect(setCollectionValue).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Theirs", updatedAt: "2026-12-01T09:20:00.000Z" }),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("saves without a version token when the loaded entry carries none", async () => {
    responder = () => ({ status: 200, body: { success: true, data: { _id: ENTRY } } });

    const saved = await saveEntry({ _id: ENTRY, title: "Mine", status: "draft" });

    expect(saved).toBe(true);
    const patch = calls.find((c) => c.method === "PATCH");
    // No version to guard on -> documented last-write-wins behaviour.
    expect(header(patch!, "If-Match")).toBeUndefined();
    expect(showConfirm).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
