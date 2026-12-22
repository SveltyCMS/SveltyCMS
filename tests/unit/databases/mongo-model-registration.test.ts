/**
 * @file tests/unit/databases/mongo-model-registration.test.ts
 * @description Regression tests for canonical MongoDB model registration and
 * system-module model binding (no literal `Theme`/`Widget`/`Tenant`/`Job`
 * collections, and `media_folders` registered before first insert).
 *
 * ### Features:
 * - registerSystemModels registers canonical physical collection names
 * - system-module binds system_theme, system_widgets, Tenant and svelty_jobs
 * - media_folders and auth/media collections are registered at connect
 */

import { describe, expect, it, vi } from "vitest";
import { registerSystemModels } from "@src/databases/mongodb/model-registration";
import { MongoSystemModule } from "@src/databases/mongodb/system-module";

interface RegisteredModel {
  name: string;
  schema: { options?: { collection?: string } };
}

function makeConnection() {
  const models: Record<string, unknown> = {};
  const registered: RegisteredModel[] = [];
  const connection = {
    models,
    model: vi.fn((name: string, schema: RegisteredModel["schema"]) => {
      const model = {
        modelName: name,
        discriminator: vi.fn(),
        discriminators: {},
      };
      models[name] = model;
      registered.push({ name, schema });
      return model;
    }),
  };
  return { connection, registered };
}

describe("registerSystemModels canonical collections", () => {
  it("registers auth, media, widget, job, tenant and media_folders models", async () => {
    const { connection, registered } = makeConnection();

    await registerSystemModels(connection as never);

    const names = registered.map((entry) => entry.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "system_content_structure",
        "system_theme",
        "system_widgets",
        "auth_users",
        "auth_sessions",
        "auth_tokens",
        "auth_api_keys",
        "auth_roles",
        "media",
        "media_folders",
        "Tenant",
        "svelty_jobs",
        "WebsiteToken",
        "SystemVirtualFolder",
      ]),
    );

    const collectionOf = (name: string): string | undefined =>
      registered.find((entry) => entry.name === name)?.schema.options?.collection;
    expect(collectionOf("Tenant")).toBe("tenants");
    expect(collectionOf("system_widgets")).toBe("system_widgets");
    expect(collectionOf("media_folders")).toBe("media_folders");
    expect(collectionOf("media")).toBe("system_media");
    expect(collectionOf("svelty_jobs")).toBe("svelty_jobs");
  });
});

describe("MongoSystemModule model binding", () => {
  it("uses canonical models instead of literal Theme/Widget/Job collections", async () => {
    const getOrCreateModel = vi.fn((_name: string, _schema?: unknown) => ({}));
    const adapter = { _getOrCreateModel: getOrCreateModel };
    const system = new MongoSystemModule(adapter as never);

    await system.themes.setupThemeModels();

    const requestedNames = getOrCreateModel.mock.calls.map((call) => String(call[0]));
    expect(requestedNames).toContain("system_theme");
    expect(requestedNames).toContain("system_widgets");
    expect(requestedNames).toContain("Tenant");
    expect(requestedNames).toContain("svelty_jobs");
    expect(requestedNames).not.toContain("Theme");
    expect(requestedNames).not.toContain("Widget");
    expect(requestedNames).not.toContain("Job");
  });
});
