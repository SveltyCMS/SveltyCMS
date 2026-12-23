/**
 * @file tests/unit/routes/remote-upload-command.test.ts
 * @description Runtime tests for the remote URL upload command: permission
 * enforcement, argument forwarding, defaults, and error mapping.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  event: {
    locals: {
      user: { _id: "u-editor", role: "editor" },
      tenantId: "tenant-1",
      permissions: [],
    } as Record<string, unknown>,
  },
}));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => state.event,
}));

const guardMocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn((locals: { user?: unknown }) => {
    if (!locals?.user) throw new Error("Unauthorized");
    return locals.user;
  }),
  requirePagePermission: vi.fn(),
}));

vi.mock("@utils/page-guards.server", () => guardMocks);

const saveMocks = vi.hoisted(() => ({
  saveRemoteMediaUrls: vi.fn().mockResolvedValue({
    success: true,
    processed: 1,
    failed: 0,
    items: [],
  }),
}));

vi.mock("@src/routes/(app)/mediagallery/save-remote-urls.server", () => saveMocks);

vi.mock("@utils/server/request-cms.server", () => ({
  remoteErrorMessage: vi.fn((err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback,
  ),
}));

import { uploadRemoteUrls } from "@src/routes/(app)/mediagallery/upload-media/remote-upload.remote";

describe("uploadRemoteUrls remote command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.event.locals = {
      user: { _id: "u-editor", role: "editor" },
      tenantId: "tenant-1",
      permissions: [],
    };
  });

  it("checks authentication and media:write before delegating", async () => {
    const result = await uploadRemoteUrls({
      urls: ["https://example.com/a.png", "https://example.com/b.png"],
      folder: "blog",
    });

    expect(guardMocks.getAuthenticatedUser).toHaveBeenCalledWith(state.event.locals);
    expect(guardMocks.requirePagePermission).toHaveBeenCalledWith(
      state.event.locals,
      "media:write",
      "Insufficient permissions to upload media",
    );
    expect(saveMocks.saveRemoteMediaUrls).toHaveBeenCalledWith({
      urls: ["https://example.com/a.png", "https://example.com/b.png"],
      folder: "blog",
      userId: "u-editor",
      tenantId: "tenant-1",
    });
    expect(result).toMatchObject({ success: true, processed: 1, failed: 0 });
  });

  it("defaults the folder to global when omitted", async () => {
    await uploadRemoteUrls({ urls: ["https://example.com/image.png"] });

    expect(saveMocks.saveRemoteMediaUrls).toHaveBeenCalledWith({
      urls: ["https://example.com/image.png"],
      folder: "global",
      userId: "u-editor",
      tenantId: "tenant-1",
    });
  });

  it("returns a failure envelope when the permission guard throws", async () => {
    guardMocks.requirePagePermission.mockImplementationOnce(() => {
      throw new Error("Insufficient permissions to upload media");
    });

    const result = await uploadRemoteUrls({
      urls: ["https://example.com/a.png", "https://example.com/b.png"],
    });

    expect(saveMocks.saveRemoteMediaUrls).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: "Insufficient permissions to upload media",
      processed: 0,
      failed: 2,
    });
  });

  it("maps an unauthenticated caller to a failure envelope", async () => {
    state.event.locals = { tenantId: "tenant-1" };

    const result = await uploadRemoteUrls({ urls: ["https://example.com/a.png"] });

    expect(result).toEqual({
      success: false,
      error: "Unauthorized",
      processed: 0,
      failed: 1,
    });
  });
});
