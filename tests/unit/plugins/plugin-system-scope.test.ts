/**
 * @vitest-environment node
 * @file tests/unit/plugins/plugin-system-scope.test.ts
 * @description Regression coverage for plugin DDL (`collection.createModel`)
 * passing a branded system-tenant scope under MULTI_TENANT while preserving
 * tenant scoping for tenant callers.
 *
 * Features:
 * - redirect-manager collection migrations pass `withSystemScope("plugin")`
 * - smart-importer ledger/DLQ/presets/delta migrations pass branded system scope
 * - ab-testing, forms, commerce, stripe and unified-data-hub plugin migrations
 *   pass `withSystemScope("plugin")` to `createModel`
 * - smart-importer collection scaffolding keeps `{ tenantId }` for tenant callers
 *   and uses the branded system scope only when no tenant is supplied
 * - Fake `createModel` runs `assertTenantContext`, so an unbranded or missing
 *   scope fails closed under MULTI_TENANT (no real filesystem/config writes)
 */

import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrivateEnv, setPrivateEnv, type AppPrivateConfig } from "@src/databases/config-state";
import {
  hasTenantBypass,
  isSystemTenantScope,
  type SystemTenantScope,
} from "@src/databases/system-tenant-scope";
import { assertTenantContext, resetSafeQueryCache } from "@src/utils/security/safe-query";
import { resetMultiTenantCache } from "@utils/tenant-isolation.server";
import type { BaseQueryOptions } from "@src/databases/db-interface";
import { migrations as redirectMigrations } from "@src/plugins/redirect-manager/index.server";
import { migrations as importerMigrations } from "@src/plugins/smart-importer/migrations/001_ledger_and_dlq";
import { migrations as abMigrations } from "@src/plugins/ab-testing/migrations/001-ab-tables";
import { migrations as formsMigrations } from "@src/plugins/forms/index.server";
import { commercePlugin } from "@src/plugins/commerce/index";
import { stripePlugin } from "@src/plugins/stripe/index";
import { migrations as hubMigrations } from "@src/plugins/unified-data-hub/migrations/001-hub-tables";

const mocks = vi.hoisted(() => ({
  getCollection: vi.fn(),
  refresh: vi.fn(),
  markFileDirty: vi.fn(),
  compile: vi.fn(),
  getCollectionFilePath: vi.fn(),
  getCollectionDisplayPath: vi.fn(),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    getCollection: (...args: unknown[]) => mocks.getCollection(...args),
    refresh: (...args: unknown[]) => mocks.refresh(...args),
  },
}));

vi.mock("@src/content/engine.server", () => ({
  markFileDirty: (...args: unknown[]) => mocks.markFileDirty(...args),
}));

vi.mock("@src/utils/compilation/compile", () => ({
  compile: (...args: unknown[]) => mocks.compile(...args),
}));

vi.mock("@utils/tenant.server", () => ({
  getCollectionFilePath: (...args: unknown[]) => mocks.getCollectionFilePath(...args),
  getCollectionDisplayPath: (...args: unknown[]) => mocks.getCollectionDisplayPath(...args),
}));

import { provisionCollectionFromMappings } from "@plugins/smart-importer/collection-scaffold";

let previousPrivateEnv: AppPrivateConfig | null = null;
let previousGlobalPrivateEnv: unknown;

function setMultiTenant(enabled: boolean): void {
  const host = globalThis as { __privateEnv?: unknown };
  host.__privateEnv = { MULTI_TENANT: enabled };
  setPrivateEnv({ MULTI_TENANT: enabled } as unknown as AppPrivateConfig);
  resetSafeQueryCache();
  resetMultiTenantCache();
}

function makeCreateModel() {
  return vi.fn(async (...args: unknown[]) => {
    const options = args[2] as BaseQueryOptions | undefined;
    assertTenantContext(options, "collection.createModel");
  });
}

function assertBrandedSystemScope(options: BaseQueryOptions | undefined): void {
  expect(options?.tenantId).toBeUndefined();
  expect(isSystemTenantScope(options?.systemScope)).toBe(true);
  expect(options?.systemScope as SystemTenantScope).toMatchObject({
    kind: "system",
    reason: "plugin",
  });
  expect(hasTenantBypass(options)).toBe(true);
}

beforeEach(() => {
  vi.clearAllMocks();
  previousPrivateEnv = getPrivateEnv();
  previousGlobalPrivateEnv = (globalThis as { __privateEnv?: unknown }).__privateEnv;
  setMultiTenant(true);

  mocks.getCollection.mockReturnValue(undefined);
  mocks.refresh.mockResolvedValue(undefined);
  mocks.compile.mockResolvedValue(undefined);
  mocks.markFileDirty.mockReturnValue(undefined);
  mocks.getCollectionFilePath.mockReturnValue(
    join(tmpdir(), "svelty-plugin-scope-test", "collections", "test.ts"),
  );
  mocks.getCollectionDisplayPath.mockReturnValue("config/test-collections/test.ts");

  vi.spyOn(fs, "mkdirSync").mockImplementation(() => undefined);
  vi.spyOn(fs, "existsSync").mockReturnValue(false);
  vi.spyOn(fs, "writeFileSync").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  (globalThis as { __privateEnv?: unknown }).__privateEnv = previousGlobalPrivateEnv;
  setPrivateEnv(previousPrivateEnv);
  resetSafeQueryCache();
  resetMultiTenantCache();
});

describe("redirect-manager migrations under MULTI_TENANT", () => {
  const cases = [
    { id: "create_redirects_collection", collection: "plugin_redirect-manager_redirects" },
    { id: "create_404_logs_collection", collection: "plugin_redirect-manager_404_logs" },
  ];

  for (const { id, collection } of cases) {
    it(`${id} passes a branded system scope to createModel`, async () => {
      const migration = redirectMigrations.find((entry) => entry.id === id);
      expect(migration).toBeDefined();
      const createModel = makeCreateModel();

      await migration!.up({
        type: "sqlite",
        collection: { createModel },
      } as never);

      expect(createModel).toHaveBeenCalledTimes(1);
      const [schema, force, options] = createModel.mock.calls[0] as [
        { _id?: string },
        boolean,
        BaseQueryOptions,
      ];
      expect(schema._id).toBe(collection);
      expect(force).toBe(false);
      assertBrandedSystemScope(options);
    });
  }
});

describe("smart-importer migrations under MULTI_TENANT", () => {
  for (const migration of importerMigrations) {
    it(`${migration.id} passes a branded system scope to createModel`, async () => {
      const createModel = makeCreateModel();

      await migration.up({ collection: { createModel } } as never);

      expect(createModel).toHaveBeenCalledTimes(1);
      const [schema, force, options] = createModel.mock.calls[0] as [
        { _id?: string },
        boolean,
        BaseQueryOptions,
      ];
      expect(schema._id).toMatch(/^plugin_importer_/);
      expect(force).toBe(false);
      assertBrandedSystemScope(options);
    });
  }
});

describe("ab-testing, forms and unified-data-hub migrations under MULTI_TENANT", () => {
  const suites = [
    { name: "ab-testing", migrations: abMigrations, pattern: /^plugin_ab-testing_/ },
    { name: "forms", migrations: formsMigrations, pattern: /^plugin_forms_/ },
    {
      name: "unified-data-hub",
      migrations: hubMigrations,
      pattern: /^plugin_unified-data-hub_/,
    },
  ];

  for (const { name, migrations, pattern } of suites) {
    for (const migration of migrations) {
      it(`${name}:${migration.id} passes a branded system scope to createModel`, async () => {
        const createModel = makeCreateModel();

        await migration.up({ collection: { createModel } } as never);

        expect(createModel).toHaveBeenCalledTimes(1);
        const [schema, force, options] = createModel.mock.calls[0] as [
          { _id?: string },
          boolean,
          BaseQueryOptions,
        ];
        expect(schema._id).toMatch(pattern);
        expect(force).toBe(false);
        assertBrandedSystemScope(options);
      });
    }
  }
});

describe("commerce and stripe migrations under MULTI_TENANT", () => {
  const suites = [
    {
      name: "commerce",
      migrations: commercePlugin.migrations ?? [],
      collections: ["commerce_addresses"],
    },
    {
      name: "stripe",
      migrations: stripePlugin.migrations ?? [],
      collections: ["plugin_stripe_payments", "plugin_stripe_customers"],
    },
  ];

  for (const { name, migrations, collections } of suites) {
    it(`${name} declares its collection migrations`, () => {
      expect(migrations).toHaveLength(collections.length);
    });

    for (const migration of migrations) {
      it(`${name}:${migration.id} passes a branded system scope to createModel`, async () => {
        const createModel = makeCreateModel();

        await migration.up({ collection: { createModel } } as never);

        expect(createModel).toHaveBeenCalledTimes(1);
        const [schema, force, options] = createModel.mock.calls[0] as [
          { _id?: string },
          boolean,
          BaseQueryOptions,
        ];
        expect(collections).toContain(schema._id);
        expect(force).toBe(false);
        assertBrandedSystemScope(options);
      });
    }
  }
});

describe("smart-importer collection scaffold scope", () => {
  const mappings = [{ source: "title", target: "title", type: "text" as const }];

  it("keeps { tenantId } for tenant-scoped callers and never widens to a system scope", async () => {
    const createModel = makeCreateModel();

    const result = await provisionCollectionFromMappings(
      { collection: { createModel } },
      "tenant-a",
      "Tenant Posts",
      mappings,
      "wordpress",
    );

    expect(result.created).toBe(true);
    expect(createModel).toHaveBeenCalledTimes(1);
    const [schema, force, options] = createModel.mock.calls[0] as [
      { _id?: string },
      boolean,
      BaseQueryOptions,
    ];
    expect(schema._id).toBe("tenant_posts");
    expect(force).toBe(false);
    expect(options).toEqual({ tenantId: "tenant-a" });
    expect(isSystemTenantScope(options.systemScope)).toBe(false);
    expect(hasTenantBypass(options)).toBe(false);
    expect(mocks.getCollection).toHaveBeenCalledWith("tenant_posts", "tenant-a");
    expect(mocks.refresh).toHaveBeenCalledWith("tenant-a");
  });

  for (const tenantId of [null, undefined]) {
    it(`uses the branded system scope when tenantId is ${String(tenantId)}`, async () => {
      const createModel = makeCreateModel();

      const result = await provisionCollectionFromMappings(
        { collection: { createModel } },
        tenantId,
        "Global Posts",
        mappings,
        "wordpress",
      );

      expect(result.created).toBe(true);
      expect(createModel).toHaveBeenCalledTimes(1);
      const [, force, options] = createModel.mock.calls[0] as [unknown, boolean, BaseQueryOptions];
      expect(force).toBe(false);
      assertBrandedSystemScope(options);
      expect(options).not.toHaveProperty("tenantId");
      expect(mocks.getCollection).toHaveBeenCalledWith("global_posts", null);
      expect(mocks.refresh).toHaveBeenCalledWith(null);
    });
  }
});
