/**
 * @file tests/unit/plugins/tenant-key.test.ts
 * @description Canonical plugin tenant key — one row per plugin per tenant.
 *
 * Plugin state/settings used to be written under `"default"`, `"global"` and
 * `"null"` by three different call sites. These tests pin the single resolver
 * every reader and writer now uses.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_PLUGIN_TENANT, resolvePluginTenantKey } from "@src/plugins/tenant-key";

describe("resolvePluginTenantKey", () => {
  it("maps a missing tenant to the default key", () => {
    expect(DEFAULT_PLUGIN_TENANT).toBe("default");
    expect(resolvePluginTenantKey(null)).toBe("default");
    expect(resolvePluginTenantKey(undefined)).toBe("default");
    expect(resolvePluginTenantKey("")).toBe("default");
    expect(resolvePluginTenantKey("   ")).toBe("default");
  });

  it("absorbs the legacy String(null) / String(undefined) keys", () => {
    expect(resolvePluginTenantKey("null")).toBe("default");
    expect(resolvePluginTenantKey("undefined")).toBe("default");
  });

  it("keeps a real tenant id unchanged", () => {
    expect(resolvePluginTenantKey("tenant-42")).toBe("tenant-42");
    expect(resolvePluginTenantKey("  tenant-42  ")).toBe("tenant-42");
  });
});
