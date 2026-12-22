/**
 * @file tests/unit/plugins/commerce-fulfillment-entitlement.test.ts
 * @description Commerce fulfillment readiness gate: enabled plugin plus active entitlement.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkEntitlement: vi.fn(),
  pluginRegistry: {
    get: vi.fn(),
    getPluginState: vi.fn(),
  },
}));

vi.mock("@src/utils/entitlement-registry", () => ({
  checkEntitlement: mocks.checkEntitlement,
}));
vi.mock("@src/plugins/registry", () => ({ pluginRegistry: mocks.pluginRegistry }));

import { isFulfillmentPluginReady } from "@src/plugins/commerce/fulfillment";

describe("isFulfillmentPluginReady", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pluginRegistry.get.mockReturnValue({ metadata: { enabled: true } });
    mocks.pluginRegistry.getPluginState.mockResolvedValue({
      enabled: true,
      settings: { apiKey: "k" },
    });
  });

  it("is unready when the entitlement is inactive", async () => {
    mocks.checkEntitlement.mockResolvedValue({ entitled: false });
    await expect(isFulfillmentPluginReady("shipping-live", "t1")).resolves.toEqual({
      ready: false,
      settings: {},
    });
    expect(mocks.checkEntitlement).toHaveBeenCalledWith("plugin", "shipping-live");
  });

  it("returns the tenant settings when enabled and entitled", async () => {
    mocks.checkEntitlement.mockResolvedValue({ entitled: true });
    await expect(isFulfillmentPluginReady("shipping-live", "t1")).resolves.toEqual({
      ready: true,
      settings: { apiKey: "k" },
    });
  });
});
