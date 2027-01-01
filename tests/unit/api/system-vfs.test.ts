/**
 * @file tests/unit/api/system-vfs.test.ts
 * @description Unit tests for the system virtual-folder handler.
 *
 * Features:
 * - GET returns the tenant folder list
 * - POST derives the path from the parent folder and rejects a missing name/parent
 * - PATCH reorder enforces the cycle guard and rewrites the moved subtree
 * - PATCH rename moves the folder and every descendant
 * - DELETE refuses non-empty folders and invalidates the mediagallery cache
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const { cacheDelete } = vi.hoisted(() => ({ cacheDelete: vi.fn() }));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: { delete: cacheDelete },
}));

import { handleSystemVirtualFolderRoutes } from "@src/routes/api/[...path]/handlers/system/system-vfs";

const tenantId = "tenant-1" as DatabaseId;
const baseUrl = "http://localhost/api/system/virtual-folder";

function ok<T>(data: T) {
  return { success: true, data };
}

function failed() {
  return { success: false, error: { message: "db error" } };
}

function buildCms(withMedia = true) {
  const virtualFolder = {
    getAll: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const getByFolder = vi.fn();
  const db: Record<string, unknown> = { system: { virtualFolder } };
  if (withMedia) db.media = { files: { getByFolder } };
  return { cms: { db } as unknown as LocalCMS, virtualFolder, getByFolder };
}

function event(method: string, body?: unknown, search = "") {
  return createMockRequestEvent({
    method,
    url: `${baseUrl}${search}`,
    body,
  }) as unknown as RequestEvent;
}

function brokenJsonEvent(method: string) {
  const ev = event(method);
  return {
    ...ev,
    request: { method, json: () => Promise.reject(new Error("invalid json")) },
  } as unknown as RequestEvent;
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function run(ev: RequestEvent, cms: LocalCMS) {
  return handleSystemVirtualFolderRoutes(ev, cms, tenantId, ["virtual-folder"]);
}

beforeEach(() => {
  vi.clearAllMocks();
  cacheDelete.mockResolvedValue(undefined);
});

describe("GET", () => {
  it("returns the folder list for the tenant", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(ok([{ _id: "f1", name: "Docs", path: "/Docs" }]));

    const res = await run(event("GET"), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.getAll).toHaveBeenCalledWith({ tenantId });
    expect(await res.text()).toContain("Docs");
    expect(cacheDelete).not.toHaveBeenCalled();
  });
});

describe("POST", () => {
  it("rejects a missing name", async () => {
    const { cms } = buildCms();

    await expect(run(event("POST", {}), cms)).rejects.toMatchObject({
      status: 400,
      message: "Folder name is required",
    });
  });

  it("treats an unparseable body like an empty one", async () => {
    const { cms } = buildCms();

    await expect(run(brokenJsonEvent("POST"), cms)).rejects.toMatchObject({ status: 400 });
  });

  it("creates a root folder and invalidates the mediagallery cache", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.create.mockResolvedValue(ok({ _id: "new-1", name: "Photos" }));

    const res = await run(event("POST", { name: "Photos" }), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.create).toHaveBeenCalledWith(
      { name: "Photos", path: "/Photos", parentId: null, order: 0, type: "folder" },
      { tenantId },
    );
    expect(cacheDelete).toHaveBeenCalledWith(`mediagallery:virtualFolders:${tenantId}`);
  });

  it("appends the name to a root-level parent path", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(ok({ _id: "p1", path: "/" }));
    virtualFolder.create.mockResolvedValue(ok({ _id: "new-2" }));

    await run(event("POST", { name: "Child", parent: "p1" }), cms);

    expect(virtualFolder.getById).toHaveBeenCalledWith("p1", { tenantId });
    expect(virtualFolder.create).toHaveBeenCalledWith(
      { name: "Child", path: "/Child", parentId: "p1", order: 0, type: "folder" },
      { tenantId },
    );
  });

  it("appends the name to a nested parent path", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(ok({ _id: "p2", path: "/Docs" }));
    virtualFolder.create.mockResolvedValue(ok({ _id: "new-3" }));

    await run(event("POST", { name: "Child", parent: "p2" }), cms);

    expect(virtualFolder.create).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/Docs/Child", parentId: "p2" }),
      { tenantId },
    );
  });

  it("rejects an unknown parent", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(failed());

    await expect(run(event("POST", { name: "Child", parent: "ghost" }), cms)).rejects.toMatchObject(
      {
        status: 404,
        message: "Parent folder not found",
      },
    );
    expect(virtualFolder.create).not.toHaveBeenCalled();
  });
});

describe("PATCH reorder", () => {
  function reorder(body: Record<string, unknown>) {
    return { action: "reorder", ...body };
  }

  it("rejects a non-array orderUpdates", async () => {
    const { cms } = buildCms();

    await expect(run(event("PATCH", reorder({ orderUpdates: "all" })), cms)).rejects.toMatchObject({
      status: 400,
      message: "orderUpdates array is required for reordering",
    });
  });

  it("rejects more than 100 updates", async () => {
    const { cms } = buildCms();
    const updates = Array.from({ length: 101 }, (_, i) => ({ folderId: `f${i}`, order: i }));

    await expect(
      run(event("PATCH", reorder({ orderUpdates: updates })), cms),
    ).rejects.toMatchObject({
      status: 400,
      message: "orderUpdates exceeds maximum limit of 100 items",
    });
  });

  it("fails when the hierarchy snapshot cannot be read", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(failed());

    await expect(
      run(event("PATCH", reorder({ orderUpdates: [{ folderId: "a", order: 1 }] })), cms),
    ).rejects.toMatchObject({ status: 500, message: "Unable to validate the folder hierarchy" });
  });

  it("refuses a move into a descendant", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(
      ok([
        { _id: "a", name: "A", path: "/A", parentId: null },
        { _id: "b", name: "B", path: "/A/B", parentId: "a" },
      ]),
    );

    await expect(
      run(
        event("PATCH", reorder({ orderUpdates: [{ folderId: "a", parentId: "b", order: 1 }] })),
        cms,
      ),
    ).rejects.toMatchObject({
      status: 400,
      message: "Cannot move a folder into itself or one of its descendants",
    });
    expect(virtualFolder.update).not.toHaveBeenCalled();
  });

  it("skips an update whose folder does not exist", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(
      ok([{ _id: "a", name: "A", path: "/A", parentId: null }]),
    );
    virtualFolder.getById.mockResolvedValue(failed());

    const res = await run(
      event("PATCH", reorder({ orderUpdates: [{ folderId: "ghost", order: 1 }] })),
      cms,
    );

    expect(res.status).toBe(200);
    expect(virtualFolder.update).not.toHaveBeenCalled();
    expect(cacheDelete).toHaveBeenCalled();
  });

  it("moves a folder to the root and rewrites its descendants", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/A", parentId: null },
      { _id: "b", name: "B", path: "/A/B", parentId: "a" },
      { _id: "c", name: "C", path: "/A/B/C", parentId: "b" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );
    virtualFolder.update.mockResolvedValue(ok(true));

    const res = await run(
      event("PATCH", reorder({ parentId: null, orderUpdates: [{ folderId: "a", order: 4 }] })),
      cms,
    );

    expect(res.status).toBe(200);
    expect(virtualFolder.update).toHaveBeenCalledWith(
      "a",
      { parentId: null, order: 4, path: "/A" },
      { tenantId },
    );
    expect(virtualFolder.update).toHaveBeenCalledWith("b", { path: "/A/B" }, { tenantId });
  });

  it("uses the parent's root path and falls back when the parent is unreadable", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "p", name: "P", path: "/", parentId: null },
      { _id: "x", name: "X", path: "/old", parentId: null },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      id === "p" ? ok(folders[0]) : ok(folders[1]),
    );
    virtualFolder.update.mockResolvedValue(ok(true));

    await run(
      event("PATCH", reorder({ orderUpdates: [{ folderId: "x", parentId: "p", order: 2 }] })),
      cms,
    );
    expect(virtualFolder.update).toHaveBeenCalledWith(
      "x",
      { parentId: "p", order: 2, path: "/X" },
      { tenantId },
    );

    vi.mocked(virtualFolder.getById).mockImplementation(async (id: string) =>
      id === "x" ? ok(folders[1]) : failed(),
    );
    await run(
      event("PATCH", reorder({ orderUpdates: [{ folderId: "x", parentId: "ghost", order: 2 }] })),
      cms,
    );
    expect(virtualFolder.update).toHaveBeenCalledWith(
      "x",
      { parentId: "ghost", order: 2, path: "/X" },
      { tenantId },
    );
  });

  it("reads the folder list once for a batch of updates", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/A", parentId: null },
      { _id: "b", name: "B", path: "/B", parentId: null },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );
    virtualFolder.update.mockResolvedValue(ok(true));

    const res = await run(
      event(
        "PATCH",
        reorder({
          orderUpdates: [
            { folderId: "a", order: 2 },
            { folderId: "b", order: 1 },
          ],
        }),
      ),
      cms,
    );

    expect(res.status).toBe(200);
    expect(virtualFolder.getAll).toHaveBeenCalledTimes(1);
  });

  it("awaits the subtree rewrite before invalidating the cache", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/A", parentId: null },
      { _id: "b", name: "B", path: "/A/B", parentId: "a" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );
    const childUpdate = deferred();
    virtualFolder.update.mockImplementation((id: string) =>
      id === "b" ? childUpdate.promise : Promise.resolve(ok(true)),
    );

    const pending = run(
      event("PATCH", reorder({ orderUpdates: [{ folderId: "a", order: 3 }] })),
      cms,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cacheDelete).not.toHaveBeenCalled();

    childUpdate.resolve(ok(true));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(cacheDelete).toHaveBeenCalledWith(`mediagallery:virtualFolders:${tenantId}`);
  });

  it("ignores updates without a folderId", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(ok([]));

    const res = await run(event("PATCH", reorder({ orderUpdates: [{ order: 1 }] })), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.getById).not.toHaveBeenCalled();
  });
});

describe("PATCH rename", () => {
  it("rejects a missing folderId or name", async () => {
    const { cms } = buildCms();

    await expect(run(event("PATCH", { folderId: "a" }), cms)).rejects.toMatchObject({
      status: 400,
      message: "folderId and name are required for rename",
    });
  });

  it("rejects an unknown folder", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(failed());

    await expect(run(event("PATCH", { folderId: "ghost", name: "X" }), cms)).rejects.toMatchObject({
      status: 404,
      message: "Folder not found",
    });
  });

  it("renames a root folder and rewrites the subtree", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/A", parentId: null },
      { _id: "b", name: "B", path: "/A/B", parentId: "a" },
      { _id: "c", name: "C", path: "/A/B/C", parentId: "b" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );

    const res = await run(event("PATCH", { folderId: "a", name: "Renamed" }), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.update).toHaveBeenCalledWith(
      "a",
      { name: "Renamed", path: "/Renamed" },
      { tenantId },
    );
    expect(virtualFolder.update).toHaveBeenCalledWith("b", { path: "/Renamed/B" }, { tenantId });
    expect(virtualFolder.update).toHaveBeenCalledWith("c", { path: "/Renamed/B/C" }, { tenantId });
    expect(cacheDelete).toHaveBeenCalledWith(`mediagallery:virtualFolders:${tenantId}`);
  });

  it("renames a nested folder under its parent path", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/Docs", parentId: null },
      { _id: "b", name: "B", path: "/Docs/B", parentId: "a" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );

    await run(event("PATCH", { folderId: "b", name: "B2" }), cms);

    expect(virtualFolder.update).toHaveBeenCalledWith(
      "b",
      { name: "B2", path: "/Docs/B2" },
      { tenantId },
    );
  });

  it("falls back to the root path when the parent cannot be read", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getAll.mockResolvedValue(ok([]));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      id === "b" ? ok({ _id: "b", name: "B", path: "/Docs/B", parentId: "a" }) : failed(),
    );

    await run(event("PATCH", { folderId: "b", name: "B2" }), cms);

    expect(virtualFolder.update).toHaveBeenCalledWith(
      "b",
      { name: "B2", path: "/B2" },
      { tenantId },
    );
  });

  it("refuses the rename when the folder list cannot be read", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "a", name: "A", path: "/A", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(failed());
    virtualFolder.update.mockResolvedValue(ok(true));

    await expect(
      run(event("PATCH", { folderId: "a", name: "Renamed" }), cms),
    ).rejects.toMatchObject({ status: 500, message: "Unable to load the folder hierarchy" });
    expect(virtualFolder.update).not.toHaveBeenCalled();
  });

  it("does not loop forever on a corrupt parent cycle", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "x", name: "X", path: "/y/x", parentId: "y" },
      { _id: "y", name: "Y", path: "/y", parentId: "x" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );

    const res = await run(event("PATCH", { folderId: "x", name: "Z" }), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.update).toHaveBeenCalledWith("y", { path: "/y/Z/Y" }, { tenantId });
  });

  it("awaits the subtree rewrite before invalidating the cache", async () => {
    const { cms, virtualFolder } = buildCms();
    const folders = [
      { _id: "a", name: "A", path: "/A", parentId: null },
      { _id: "b", name: "B", path: "/A/B", parentId: "a" },
    ];
    virtualFolder.getAll.mockResolvedValue(ok(folders));
    virtualFolder.getById.mockImplementation(async (id: string) =>
      ok(folders.find((folder) => folder._id === id)),
    );
    const childUpdate = deferred();
    virtualFolder.update.mockImplementation((id: string) =>
      id === "b" ? childUpdate.promise : Promise.resolve(ok(true)),
    );

    const pending = run(event("PATCH", { folderId: "a", name: "Renamed" }), cms);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cacheDelete).not.toHaveBeenCalled();

    childUpdate.resolve(ok(true));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(cacheDelete).toHaveBeenCalledWith(`mediagallery:virtualFolders:${tenantId}`);
  });
});

describe("DELETE", () => {
  it("deletes an empty folder named in the query string", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(ok([]));
    getByFolder.mockResolvedValue(ok({ total: 0, items: [] }));
    virtualFolder.delete.mockResolvedValue(ok(true));

    const res = await run(event("DELETE", undefined, "?folderId=f1"), cms);

    expect(res.status).toBe(200);
    expect(getByFolder).toHaveBeenCalledWith("f1", { tenantId, pageSize: 1 });
    expect(virtualFolder.delete).toHaveBeenCalledWith("f1", { tenantId });
    expect(cacheDelete).toHaveBeenCalledWith(`mediagallery:virtualFolders:${tenantId}`);
  });

  it("accepts the folderId from the request body", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f2", name: "F2", path: "/F2", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(ok([]));
    getByFolder.mockResolvedValue(ok({ total: 0 }));
    virtualFolder.delete.mockResolvedValue(ok(true));

    const res = await run(event("DELETE", { folderId: "f2" }), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.delete).toHaveBeenCalledWith("f2", { tenantId });
  });

  it("requires a folderId", async () => {
    const { cms } = buildCms();

    await expect(run(event("DELETE", {}), cms)).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
  });

  it("rejects an unknown folder", async () => {
    const { cms, virtualFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(failed());

    await expect(run(event("DELETE", undefined, "?folderId=ghost"), cms)).rejects.toMatchObject({
      status: 404,
      message: "Folder not found",
    });
  });

  it("refuses a folder that still has subfolders", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(
      ok([
        { _id: "f1", parentId: null },
        { _id: "c1", parentId: "f1" },
      ]),
    );
    getByFolder.mockResolvedValue(ok({ total: 0 }));

    await expect(run(event("DELETE", undefined, "?folderId=f1"), cms)).rejects.toMatchObject({
      status: 409,
      code: "FOLDER_NOT_EMPTY",
      message: expect.stringContaining("1 subfolder"),
    });
    expect(virtualFolder.delete).not.toHaveBeenCalled();
  });

  it("refuses a folder that still has files", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(ok([]));
    getByFolder.mockResolvedValue(ok({ total: 2 }));

    await expect(run(event("DELETE", undefined, "?folderId=f1"), cms)).rejects.toMatchObject({
      status: 409,
      code: "FOLDER_NOT_EMPTY",
      message: expect.stringContaining("2 files"),
    });
  });

  it("fails closed when the folder list cannot be read", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(failed());
    getByFolder.mockResolvedValue(ok({ total: 0 }));

    await expect(run(event("DELETE", undefined, "?folderId=f1"), cms)).rejects.toMatchObject({
      status: 500,
      message: "Unable to verify that the folder is empty",
    });
    expect(virtualFolder.delete).not.toHaveBeenCalled();
  });

  it("fails closed when the file count cannot be read", async () => {
    const { cms, virtualFolder, getByFolder } = buildCms();
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(ok([]));
    getByFolder.mockResolvedValue(failed());

    await expect(run(event("DELETE", undefined, "?folderId=f1"), cms)).rejects.toMatchObject({
      status: 500,
      message: "Unable to verify that the folder is empty",
    });
    expect(virtualFolder.delete).not.toHaveBeenCalled();
  });

  it("deletes without a media store on the cms", async () => {
    const { cms, virtualFolder } = buildCms(false);
    virtualFolder.getById.mockResolvedValue(
      ok({ _id: "f1", name: "F1", path: "/F1", parentId: null }),
    );
    virtualFolder.getAll.mockResolvedValue(ok([]));
    virtualFolder.delete.mockResolvedValue(ok(true));

    const res = await run(event("DELETE", undefined, "?folderId=f1"), cms);

    expect(res.status).toBe(200);
    expect(virtualFolder.delete).toHaveBeenCalledWith("f1", { tenantId });
  });
});

describe("unsupported methods", () => {
  it("answers 405 for PUT", async () => {
    const { cms } = buildCms();

    await expect(run(event("PUT"), cms)).rejects.toMatchObject({
      status: 405,
      message: "Method PUT not allowed for system-virtual-folder",
    });
  });
});
