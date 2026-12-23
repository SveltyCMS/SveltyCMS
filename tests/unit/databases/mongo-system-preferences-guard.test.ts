/**
 * @file tests/unit/databases/mongo-system-preferences-guard.test.ts
 * @description Regression test for the connect-time legacy index cleanup on the
 * `system_preferences` and `system_theme` collections.
 *
 * `createIndexes()` only creates, never drops, so upgraded deployments keep the
 * old constraints. `ensureSystemPreferenceIndexGuard` removes the legacy theme
 * `name_1` index and the legacy `system_preferences` indexes
 * (`key_1_tenantId_1`, `userId_1_layoutId_1_scope_1`) that would otherwise keep
 * the old collision semantics alive.
 */

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  registerSystemModels: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("mongoose", () => {
  class Schema {
    static Types = { Mixed: {}, ObjectId: class ObjectId {} };
    statics: Record<string, unknown> = {};
    index = vi.fn();
    constructor(_definition?: unknown, _options?: unknown) {}
  }
  const mongooseStub = {
    Schema,
    Types: { ObjectId: class ObjectId {} },
    model: vi.fn(),
    models: {},
    connection: { models: {} },
  };
  return { default: mongooseStub, ...mongooseStub };
});

vi.mock("@src/databases/mongodb/model-registration", () => ({
  registerSystemModels: mocks.registerSystemModels,
}));

import { MongoAdapterCore } from "@src/databases/mongodb/adapter-core";
import type { IBatchAdapter, ICrudAdapter } from "@src/databases/db-interface";

class TestMongoCore extends MongoAdapterCore {
  public get crud(): ICrudAdapter {
    throw new Error("crud not used");
  }
  public get batch(): IBatchAdapter {
    throw new Error("batch not used");
  }
}

function fakeModel(collectionName: string, indexNames: string[]) {
  const dropIndex = vi.fn().mockResolvedValue(undefined);
  const indexes = vi.fn().mockResolvedValue(indexNames.map((name) => ({ name })));
  return {
    modelName: collectionName,
    collection: { name: collectionName, indexes, dropIndex },
    dropIndex,
    indexes,
  };
}

describe("MongoAdapterCore legacy index cleanup", () => {
  it("drops legacy theme and system_preferences indexes by name", async () => {
    const prefs = fakeModel("system_preferences", [
      "key_1_tenantId_1",
      "userId_1_layoutId_1_scope_1",
      "system_preferences_key_tenant_unique",
    ]);
    const theme = fakeModel("system_theme", ["name_1", "name_1_tenantId_1"]);

    const adapter = new TestMongoCore();
    (adapter as unknown as { _connection: unknown })._connection = {
      models: { SystemPreferences: prefs, system_theme: theme },
    };

    await (
      adapter as unknown as { ensureSystemPreferenceIndexGuard: () => Promise<void> }
    ).ensureSystemPreferenceIndexGuard();

    expect(prefs.dropIndex).toHaveBeenCalledWith("key_1_tenantId_1");
    expect(prefs.dropIndex).toHaveBeenCalledWith("userId_1_layoutId_1_scope_1");
    expect(prefs.dropIndex).not.toHaveBeenCalledWith("system_preferences_key_tenant_unique");
    expect(theme.dropIndex).toHaveBeenCalledWith("name_1");
    expect(theme.dropIndex).not.toHaveBeenCalledWith("name_1_tenantId_1");
  });

  it("waits for both legacy-index passes before resolving", async () => {
    let releasePrefs = (): void => {};
    let releaseTheme = (): void => {};
    const prefsGate = new Promise<void>((resolve) => {
      releasePrefs = resolve;
    });
    const themeGate = new Promise<void>((resolve) => {
      releaseTheme = resolve;
    });
    const prefs = fakeModel("system_preferences", []);
    prefs.indexes.mockImplementation(async () => {
      await prefsGate;
      return [{ name: "key_1_tenantId_1" }];
    });
    const theme = fakeModel("system_theme", []);
    theme.indexes.mockImplementation(async () => {
      await themeGate;
      return [{ name: "name_1" }];
    });

    const adapter = new TestMongoCore();
    (adapter as unknown as { _connection: unknown })._connection = {
      models: { SystemPreferences: prefs, system_theme: theme },
    };
    const guard = (
      adapter as unknown as { ensureSystemPreferenceIndexGuard: () => Promise<void> }
    ).ensureSystemPreferenceIndexGuard();

    let settled = false;
    void guard.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    // The theme pass must not start until the preferences pass completes — an
    // un-awaited first call would start both passes and leak failures.
    expect(prefs.indexes).toHaveBeenCalledTimes(1);
    expect(theme.indexes).not.toHaveBeenCalled();

    releasePrefs();
    releaseTheme();
    await guard;
    expect(prefs.dropIndex).toHaveBeenCalledWith("key_1_tenantId_1");
    expect(theme.dropIndex).toHaveBeenCalledWith("name_1");
  });

  it("is a no-op when the models are not registered", async () => {
    const adapter = new TestMongoCore();
    (adapter as unknown as { _connection: unknown })._connection = { models: {} };

    await expect(
      (
        adapter as unknown as { ensureSystemPreferenceIndexGuard: () => Promise<void> }
      ).ensureSystemPreferenceIndexGuard(),
    ).resolves.toBeUndefined();
  });
});
