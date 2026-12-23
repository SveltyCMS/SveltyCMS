/**
 * @file tests/unit/multi-tenancy/tenant-isolation.test.ts
 * @description Server-only tenant isolation: demo/multi-tenant flag resolution
 * (settings + private-env fallback, 5s cache, pre-boot non-poisoning) and the
 * `withTenant()` fail-closed guard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  env: null as null | { MULTI_TENANT?: unknown; DEMO?: unknown },
  throwOnRead: false,
  reads: [] as string[],
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: (key: string) => {
    state.reads.push(key);
    if (state.throwOnRead) throw new Error("settings unavailable");
    return state.settings[key];
  },
}));

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => state.env,
}));

import { AppError } from "@utils/error-handling";
import {
  isDemoModeEnabled,
  isMultiTenantEnabled,
  resetMultiTenantCache,
  withTenant,
} from "@utils/tenant-isolation.server";

beforeEach(() => {
  resetMultiTenantCache();
  state.settings = {};
  state.env = null;
  state.throwOnRead = false;
  state.reads = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isDemoModeEnabled", () => {
  it("coerces boolean and string DEMO values", () => {
    state.settings = { DEMO: true };
    expect(isDemoModeEnabled()).toBe(true);

    resetMultiTenantCache();
    state.settings = { DEMO: "true" };
    expect(isDemoModeEnabled()).toBe(true);

    resetMultiTenantCache();
    state.settings = { DEMO: false };
    expect(isDemoModeEnabled()).toBe(false);

    resetMultiTenantCache();
    state.settings = { DEMO: "false" };
    expect(isDemoModeEnabled()).toBe(false);
  });

  it("falls back to the bootstrap env snapshot when the setting is undefined", () => {
    state.env = { DEMO: true };
    expect(isDemoModeEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { DEMO: "true" };
    expect(isDemoModeEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { DEMO: false };
    expect(isDemoModeEnabled()).toBe(false);
  });

  it("does not cache a pre-boot false before settings or env are available", () => {
    expect(isDemoModeEnabled()).toBe(false);
    state.settings = { DEMO: true };
    expect(isDemoModeEnabled()).toBe(true);

    state.reads = [];
    expect(isDemoModeEnabled()).toBe(true);
    expect(state.reads).not.toContain("DEMO");
  });

  it("caches the resolved value for the 5s TTL and re-reads afterwards", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    state.settings = { DEMO: true };
    expect(isDemoModeEnabled()).toBe(true);

    state.settings = { DEMO: false };
    now.mockReturnValue(1_004_999);
    expect(isDemoModeEnabled()).toBe(true);

    now.mockReturnValue(1_005_000);
    expect(isDemoModeEnabled()).toBe(false);
  });

  it("returns false when the settings lookup throws", () => {
    state.throwOnRead = true;
    expect(isDemoModeEnabled()).toBe(false);
  });
});

describe("isMultiTenantEnabled", () => {
  it("coerces boolean and string MULTI_TENANT settings", () => {
    state.settings = { MULTI_TENANT: true };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.settings = { MULTI_TENANT: "true" };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.settings = { MULTI_TENANT: false };
    expect(isMultiTenantEnabled()).toBe(false);

    resetMultiTenantCache();
    state.settings = { MULTI_TENANT: "false" };
    expect(isMultiTenantEnabled()).toBe(false);
  });

  it("falls back to the bootstrap env snapshot for MULTI_TENANT and DEMO", () => {
    state.env = { MULTI_TENANT: true };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { MULTI_TENANT: "true" };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { MULTI_TENANT: false, DEMO: true };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { DEMO: "true" };
    expect(isMultiTenantEnabled()).toBe(true);

    resetMultiTenantCache();
    state.env = { MULTI_TENANT: false, DEMO: false };
    expect(isMultiTenantEnabled()).toBe(false);
  });

  it("lets an explicit false setting override an env snapshot", () => {
    state.settings = { MULTI_TENANT: false };
    state.env = { MULTI_TENANT: true, DEMO: false };
    expect(isMultiTenantEnabled()).toBe(false);
  });

  it("treats DEMO from settings as implying tenant isolation", () => {
    state.settings = { MULTI_TENANT: false, DEMO: "true" };
    expect(isMultiTenantEnabled()).toBe(true);
  });

  it("does not cache a pre-boot false before settings or env are available", () => {
    expect(isMultiTenantEnabled()).toBe(false);
    state.settings = { MULTI_TENANT: true };
    expect(isMultiTenantEnabled()).toBe(true);

    state.reads = [];
    expect(isMultiTenantEnabled()).toBe(true);
    expect(state.reads).not.toContain("MULTI_TENANT");
  });

  it("caches the resolved value for the 5s TTL and re-reads afterwards", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
    state.settings = { MULTI_TENANT: true };
    expect(isMultiTenantEnabled()).toBe(true);

    state.settings = { MULTI_TENANT: false };
    now.mockReturnValue(2_004_999);
    expect(isMultiTenantEnabled()).toBe(true);

    now.mockReturnValue(2_005_000);
    expect(isMultiTenantEnabled()).toBe(false);
  });

  it("returns false when the settings lookup throws", () => {
    state.throwOnRead = true;
    expect(isMultiTenantEnabled()).toBe(false);
  });
});

describe("withTenant", () => {
  it("rejects an empty tenant id with INVALID_TENANT_ID", async () => {
    const operation = vi.fn(async () => "never");

    await expect(withTenant("", operation)).rejects.toMatchObject({
      name: "AppError",
      status: 400,
      code: "INVALID_TENANT_ID",
    });
    await expect(withTenant("", operation)).rejects.toBeInstanceOf(AppError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("runs the operation for an explicit tenant id even in multi-tenant mode", async () => {
    state.settings = { MULTI_TENANT: true };
    resetMultiTenantCache();
    const operation = vi.fn(async () => 42);

    await expect(withTenant("acme", operation, { collection: "posts" })).resolves.toBe(42);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("allows operations without a tenant in single-tenant mode", async () => {
    state.settings = { MULTI_TENANT: false };
    resetMultiTenantCache();
    const operation = vi.fn(async () => "ok");

    await expect(withTenant(null, operation, { collection: "posts" })).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("fails closed in multi-tenant mode when no tenant is provided", async () => {
    state.settings = { MULTI_TENANT: true };
    resetMultiTenantCache();
    const operation = vi.fn(async () => "never");

    await expect(withTenant(undefined, operation, { collection: "posts" })).rejects.toMatchObject({
      name: "AppError",
      status: 403,
      code: "TENANT_REQUIRED",
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it("reports unknown collection names and allows explicit global context", async () => {
    state.settings = { MULTI_TENANT: true };
    resetMultiTenantCache();

    await expect(withTenant(null, async () => "never")).rejects.toThrow("collection: unknown");
    await expect(
      withTenant(null, async () => "global", { allowGlobal: true, collection: "settings" }),
    ).resolves.toBe("global");
  });
});
