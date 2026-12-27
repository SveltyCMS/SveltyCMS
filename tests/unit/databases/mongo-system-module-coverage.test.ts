/**
 * @file tests/unit/databases/mongo-system-module-coverage.test.ts
 * @description Unit coverage for MongoDB system-module branches: theme updates,
 * virtual-folder exists() delegation, per-row user preference paths and the
 * tenant/job list wrappers.
 *
 * Features:
 * - covers themes.update THEME_NOT_FOUND response when the model returns null
 * - covers themes.update success passthrough
 * - covers virtualFolder.exists delegation and tenant filtering
 * - covers user-scoped preference get/getMany/getByCategory/setMany/delete/deleteMany
 * - covers tenants.list and jobs.list through the CRUD repository
 */

import { describe, expect, it, vi } from "vitest";
import type { BaseEntity, DatabaseId, ISODateString, Theme } from "@src/databases/db-interface";
import { MongoSystemModule } from "@src/databases/mongodb/system-module";
import { logger } from "@utils/logger";

const iso = "2026-01-01T00:00:00.000Z" as ISODateString;

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    isBootstrapping: vi.fn(() => true),
    clearByPattern: vi.fn(async () => {}),
  },
}));

interface ModelMap {
  [name: string]: Record<string, unknown>;
}

function makeSystem(models: ModelMap): MongoSystemModule {
  const getOrCreateModel = vi.fn((name: string): Record<string, unknown> => models[name] ?? {});
  return new MongoSystemModule({
    _getOrCreateModel: getOrCreateModel,
    mapQuery: (query: Record<string, unknown>) => query,
  } as never);
}

function makeThemeModel() {
  const exec = vi.fn();
  const findOneAndUpdate = vi.fn(() => ({ lean: () => ({ exec }) }));
  return { model: { findOneAndUpdate }, exec, findOneAndUpdate };
}

function makeFolderModel() {
  const exec = vi.fn();
  const findOne = vi.fn(() => ({ lean: () => ({ exec }) }));
  return { model: { findOne }, exec, findOne };
}

function makePreferenceModel() {
  const findOne = vi.fn();
  const find = vi.fn();
  const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));
  const deleteMany = vi.fn(async () => ({}));
  const bulkWrite = vi.fn(async () => ({}));
  const updateOne = vi.fn(async () => ({}));
  return {
    model: { findOne, find, deleteOne, deleteMany, bulkWrite, updateOne },
    findOne,
    find,
    deleteOne,
    deleteMany,
    bulkWrite,
  };
}

function makeFindModel(rows: Array<Record<string, unknown>>) {
  const exec = vi.fn().mockResolvedValue(rows);
  const lean = vi.fn(() => ({ exec }));
  const limit = vi.fn(() => ({ lean }));
  const skip = vi.fn(() => ({ limit }));
  const sort = vi.fn(() => ({ skip }));
  const find = vi.fn(() => ({ sort }));
  return {
    model: { find, schema: { paths: {} } },
    find,
    exec,
  };
}

function makeThemeCreate() {
  return {
    name: "Default",
    path: "default",
    config: { assetsPath: "/assets", tailwindConfigPath: "/tailwind" },
    isDefault: true,
    isActive: true,
  };
}

function makeTheme(overrides: Partial<Theme> = {}): Theme {
  const base: BaseEntity & Theme = {
    _id: "theme-1" as DatabaseId,
    config: { assetsPath: "/assets", tailwindConfigPath: "/tailwind" },
    createdAt: iso,
    isActive: true,
    isDefault: false,
    name: "Updated",
    path: "theme-1",
    tenantId: "tenant-1" as DatabaseId,
    updatedAt: iso,
    ...overrides,
  };
  return base;
}

describe("MongoSystemModule themes.update", () => {
  it("returns THEME_NOT_FOUND when the theme update resolves to null", async () => {
    const theme = makeThemeModel();
    theme.exec.mockResolvedValueOnce(null);
    const system = makeSystem({ system_theme: theme.model });

    const result = await system.themes.update(
      "theme-1" as DatabaseId,
      { name: "Updated" },
      { tenantId: "tenant-1" as DatabaseId },
    );

    expect(theme.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "theme-1", tenantId: "tenant-1" },
      { $set: expect.objectContaining({ name: "Updated" }) },
      { returnDocument: "after" },
    );
    expect(result).toEqual({
      success: false,
      message: "Theme not found",
      error: { code: "THEME_NOT_FOUND", message: "Theme not found" },
    });
  });

  it("passes through the updated theme document", async () => {
    const theme = makeThemeModel();
    const updated = makeTheme();
    theme.exec.mockResolvedValueOnce(updated);
    const system = makeSystem({ system_theme: theme.model });

    const result = await system.themes.update(
      "theme-1" as DatabaseId,
      { name: "Updated" },
      { tenantId: "tenant-1" as DatabaseId },
    );

    expect(result).toEqual({ success: true, data: updated });
  });
});

describe("MongoSystemModule virtualFolder.exists", () => {
  it("delegates to the folder model with a tenant-scoped path query", async () => {
    const folder = makeFolderModel();
    folder.exec.mockResolvedValueOnce({ _id: "folder-1", path: "/docs" });
    const system = makeSystem({ SystemVirtualFolder: folder.model });

    const result = await system.virtualFolder.exists("/docs", {
      tenantId: "tenant-1" as DatabaseId,
    });

    expect(folder.findOne).toHaveBeenCalledWith(
      { path: "/docs", tenantId: "tenant-1" },
      { _id: 1 },
    );
    expect(result).toEqual({ success: true, data: true });
  });

  it("returns false when no folder matches and omits tenant when absent", async () => {
    const folder = makeFolderModel();
    folder.exec.mockResolvedValueOnce(null);
    const system = makeSystem({ SystemVirtualFolder: folder.model });

    const result = await system.virtualFolder.exists("/missing");

    expect(folder.findOne).toHaveBeenCalledWith({ path: "/missing" }, { _id: 1 });
    expect(result).toEqual({ success: true, data: false });
  });
});

describe("MongoSystemModule user-scoped preferences", () => {
  const userId = "user-1" as DatabaseId;

  it("reads a single user preference row and returns null when absent", async () => {
    const prefs = makePreferenceModel();
    prefs.findOne
      .mockReturnValueOnce({ lean: async () => ({ key: "theme", value: { mode: "dark" } }) })
      .mockReturnValueOnce({ lean: async () => null });
    const system = makeSystem({ SystemPreferences: prefs.model });

    const found = await system.preferences.get<{ mode: string }>("theme", {
      scope: "user",
      userId,
    });
    expect(prefs.findOne).toHaveBeenNthCalledWith(1, {
      key: "theme",
      scope: "user",
      userId: "user-1",
    });
    expect(found).toEqual({ success: true, data: { mode: "dark" } });

    const missing = await system.preferences.get("theme", { scope: "user", userId });
    expect(prefs.findOne).toHaveBeenNthCalledWith(2, {
      key: "theme",
      scope: "user",
      userId: "user-1",
    });
    expect(missing).toEqual({ success: true, data: null });
  });

  it("deletes one or many user preference rows scoped by user", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const prefs = makePreferenceModel();
    prefs.deleteOne
      .mockResolvedValueOnce({ deletedCount: 0 })
      .mockResolvedValueOnce({ deletedCount: 1 });
    const system = makeSystem({ SystemPreferences: prefs.model });

    await expect(system.preferences.delete("theme", { scope: "user", userId })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(prefs.deleteOne).toHaveBeenNthCalledWith(1, {
      key: "theme",
      scope: "user",
      userId: "user-1",
    });
    // The await on deleteOne matters: a not-found row must still log the warning.
    expect(warn).toHaveBeenCalledTimes(1);

    await expect(system.preferences.delete("theme", { scope: "user", userId })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(prefs.deleteOne).toHaveBeenNthCalledWith(2, {
      key: "theme",
      scope: "user",
      userId: "user-1",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();

    await expect(
      system.preferences.deleteMany(["theme", "layout"], { scope: "user", userId }),
    ).resolves.toEqual({ success: true, data: undefined });
    expect(prefs.deleteMany).toHaveBeenCalledWith({
      key: { $in: ["theme", "layout"] },
      scope: "user",
      userId: "user-1",
    });
  });

  it("reads multiple user preferences and maps them by key", async () => {
    const prefs = makePreferenceModel();
    prefs.find.mockReturnValueOnce({
      lean: async () => [
        { key: "a", value: 1 },
        { key: "b", value: 2 },
      ],
    });
    const system = makeSystem({ SystemPreferences: prefs.model });

    const result = await system.preferences.getMany<number>(["a", "b"], {
      scope: "user",
      userId,
    });

    expect(prefs.find).toHaveBeenCalledWith({
      key: { $in: ["a", "b"] },
      scope: "user",
      userId: "user-1",
    });
    expect(result).toEqual({ success: true, data: { a: 1, b: 2 } });
  });

  it("reads user preferences filtered by visibility category", async () => {
    const prefs = makePreferenceModel();
    prefs.find.mockReturnValueOnce({
      lean: async () => [{ key: "theme", value: "dark" }],
    });
    const system = makeSystem({ SystemPreferences: prefs.model });

    const result = await system.preferences.getByCategory<string>("appearance", {
      scope: "user",
      userId,
    });

    expect(prefs.find).toHaveBeenCalledWith({
      scope: "user",
      userId: "user-1",
      visibility: "appearance",
    });
    expect(result).toEqual({ success: true, data: { theme: "dark" } });
  });

  it("upserts a single user preference with category visibility and the private default", async () => {
    const prefs = makePreferenceModel();
    const system = makeSystem({ SystemPreferences: prefs.model });

    await expect(
      system.preferences.set("theme", "dark", {
        scope: "user",
        userId,
        category: "appearance",
      }),
    ).resolves.toEqual({ success: true, data: undefined });
    expect(prefs.model.updateOne).toHaveBeenNthCalledWith(
      1,
      { key: "theme", scope: "user", userId: "user-1" },
      {
        $set: expect.objectContaining({
          value: "dark",
          scope: "user",
          userId: "user-1",
          visibility: "appearance",
          tenantId: null,
        }),
      },
      { upsert: true },
    );

    await expect(
      system.preferences.set("layout", "compact", { scope: "user", userId }),
    ).resolves.toEqual({ success: true, data: undefined });
    expect(prefs.model.updateOne).toHaveBeenNthCalledWith(
      2,
      { key: "layout", scope: "user", userId: "user-1" },
      {
        $set: expect.objectContaining({
          value: "compact",
          visibility: "private",
          tenantId: null,
        }),
      },
      { upsert: true },
    );
  });

  it("upserts user preferences and rejects entries missing a userId", async () => {
    const prefs = makePreferenceModel();
    const system = makeSystem({ SystemPreferences: prefs.model });

    const saved = await system.preferences.setMany([
      {
        key: "theme",
        value: "dark",
        scope: "user",
        userId,
        category: "appearance",
      },
    ]);

    expect(saved).toEqual({ success: true, data: undefined });
    expect(prefs.bulkWrite).toHaveBeenCalledWith(
      [
        {
          updateOne: {
            filter: { key: "theme", scope: "user", userId: "user-1" },
            update: {
              $set: {
                value: "dark",
                scope: "user",
                userId: "user-1",
                visibility: "appearance",
                tenantId: null,
                updatedAt: expect.any(String),
              },
            },
            upsert: true,
          },
        },
      ],
      { ordered: false },
    );

    const rejected = await system.preferences.setMany([
      { key: "theme", value: "dark", scope: "user" },
    ]);
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.message).toBe("Failed to set multiple preferences");
      expect(rejected.error.code).toBe("PREFERENCE_SET_MANY_ERROR");
      expect(rejected.error.message).toBe("User ID is required for user-scoped preferences.");
    }
    expect(prefs.bulkWrite).toHaveBeenCalledTimes(1);
  });
});

describe("MongoSystemModule list wrappers", () => {
  it("tenants.list delegates through the CRUD repository", async () => {
    const rows = [{ _id: "tenant-1", name: "Acme", createdAt: iso, updatedAt: iso }];
    const tenantModel = makeFindModel(rows);
    const system = makeSystem({ Tenant: tenantModel.model });

    const result = await system.tenants.list();

    expect(tenantModel.find).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: true, data: rows, meta: expect.any(Object) });
  });

  it("jobs.list maps status and taskType options into the repository filter", async () => {
    const rows = [
      {
        _id: "job-1",
        status: "pending",
        taskType: "email",
        createdAt: iso,
        updatedAt: iso,
      },
    ];
    const jobModel = makeFindModel(rows);
    const system = makeSystem({ svelty_jobs: jobModel.model });

    const result = await system.jobs.list({ status: "pending", taskType: "email" });

    expect(jobModel.find).toHaveBeenCalledWith(
      { status: "pending", taskType: "email", isDeleted: { $ne: true } },
      "",
      expect.any(Object),
    );
    expect(result).toEqual({ success: true, data: rows, meta: expect.any(Object) });
  });
});

describe("MongoSystemModule theme writes await their inner promise", () => {
  /** Inject a fake methods bundle so the await chain is observable. */
  function withThemeMethods(themeMethods: Record<string, unknown>): MongoSystemModule {
    const system = makeSystem({});
    (system as unknown as { _methods: Record<string, unknown> })._methods = {
      themes: themeMethods,
    };
    return system;
  }

  it("themes.ensure resolves only after the inner ensure promise settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const innerEnsure = vi.fn(async () => {
      await gate;
      return { success: true, data: makeTheme() };
    });
    const system = withThemeMethods({ ensure: innerEnsure });

    let settled = false;
    const pending = system.themes.ensure(makeTheme()).then((value) => {
      settled = true;
      return value;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(innerEnsure).toHaveBeenCalledTimes(1);
    release();
    const result = await pending;
    expect(settled).toBe(true);
    expect(result).toEqual(makeTheme());
  });

  it("themes.storeThemes resolves only after the inner storeThemes promise settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const innerStore = vi.fn(async () => {
      await gate;
    });
    const system = withThemeMethods({ storeThemes: innerStore });

    let settled = false;
    const pending = system.themes.storeThemes([makeTheme()]).then(() => {
      settled = true;
    });

    // Yield several microtasks: an un-awaited inner call would settle here.
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(settled).toBe(false);
    expect(innerStore).toHaveBeenCalledTimes(1);
    release();
    await pending;
    expect(settled).toBe(true);
  });

  it("themes.install stamps options.tenantId when the payload has none", async () => {
    const innerInstall = vi.fn(async () => ({ success: true, data: makeTheme() }));
    const system = withThemeMethods({ install: innerInstall });

    await system.themes.install(makeThemeCreate(), { tenantId: "options-tenant" } as never);

    expect(innerInstall).toHaveBeenCalledTimes(1);
    expect((innerInstall.mock.calls[0] as unknown[])[0]).toMatchObject({
      tenantId: "options-tenant",
    });
  });

  it("themes.install keeps the payload tenantId over options", async () => {
    const innerInstall = vi.fn(async () => ({ success: true, data: makeTheme() }));
    const system = withThemeMethods({ install: innerInstall });

    await system.themes.install(
      { ...makeThemeCreate(), tenantId: "payload-tenant" } as never,
      { tenantId: "options-tenant" } as never,
    );

    expect((innerInstall.mock.calls[0] as unknown[])[0]).toMatchObject({
      tenantId: "payload-tenant",
    });
  });

  it("themes.storeThemes stamps tenantId from options for payloads without one", async () => {
    const innerStore = vi.fn(async () => undefined);
    const system = withThemeMethods({ storeThemes: innerStore });

    await system.themes.storeThemes([makeTheme({ tenantId: undefined })], {
      tenantId: "options-tenant",
    } as never);

    expect(innerStore).toHaveBeenCalledTimes(1);
    expect((innerStore.mock.calls[0] as unknown[])[0]).toEqual([
      expect.objectContaining({ tenantId: "options-tenant" }),
    ]);
  });

  it("themes.ensure stamps tenantId from options and resolves the inner data", async () => {
    const innerEnsure = vi.fn(async () => ({ success: true, data: makeTheme() }));
    const system = withThemeMethods({ ensure: innerEnsure });

    const result = await system.themes.ensure(makeThemeCreate(), {
      tenantId: "options-tenant",
    } as never);

    expect((innerEnsure.mock.calls[0] as unknown[])[0]).toMatchObject({
      tenantId: "options-tenant",
    });
    expect(result).toEqual(makeTheme());
  });
});
